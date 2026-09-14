from __future__ import annotations

import asyncio
import json
from typing import Any

from blade_agent.core.runtime.types import LLMRequestConfig

from ...llm.errors import ProviderLLMError
from .archive import _archive_payload, _build_tool_name_map
from .types import ArchivedFile, SummarizerError

# 只在"模型成功返回但摘要文本为空"时重试。provider 请求失败不走这个预算：
# 客户端已经为它支持的瞬时错误跑过自己的退避，摘要层再原样重放同一个请求，
# 只会把一次确定性失败（参数非法、鉴权、模型不存在）放大成 N 次上游请求
# （#2695 现场：每次压缩 3 次 400，上游按非法请求风控）。
_MAX_EMPTY_SUMMARY_ATTEMPTS = 3

SUMMARIZATION_SYSTEM_PROMPT = """\
你是一个对话上下文压缩助手。

设想这个任务即将交接给一位接手这份工作的同事——他没有参与过此前的对话，但需要接着\
干下去。你的任务是阅读完整对话，然后按下面指定的确切格式写一份交接文档式的结构化摘要。\
目标是：让这位接手同事读完摘要，就能清楚"当下要做什么、怎么做、已经做到哪一步、关键\
信息在哪"，并立即继续工作，无需再回头读早期对话。

不要续写对话，不要回答对话中出现的任何问题。只输出结构化摘要本身。
"""

SUMMARIZATION_PROMPT = """\
以上是一段需要压缩的对话。想象你要把这项工作交接给一位刚加入的同事——他看不到原始对话，\
只能读你写的摘要。请生成一份结构化的交接文档，让他读完就能直接接手继续干。

必须严格按照以下格式输出：

## 用户目标
[用户想完成什么？如果这段对话涉及多个任务，可以分条列出。]

## 约束与偏好
- [用户提到的任何约束、偏好或要求]
- [如果没有，填写 "(无)"]

## 进展
### 已完成
- [x] [已完成的任务或变更]

### 进行中
- [ ] [当前正在进行的工作]

### 受阻
- [如果有阻塞进度的问题，在此列出]

## 关键决策
- **[决策]**：[简要理由]

## 下一步
1. [按顺序列出接下来应该发生的事情，写得足够具体让接手同事能直接执行]

## 关键上下文
- [继续工作所需的任何数据、示例或引用]
- [精确保留文件路径、函数名、错误消息等原文]
- [如果本次压缩归档了历史工具结果，在这里列出它们的相对路径，以便后续 agent 通过 \
  Read 工具按需回读]
- [如果不适用，填写 "(无)"]

写作要求：
1. **聚合重复的工具调用**：如果同一工具被连续多次调用且语义相同（例如 `add_scenario_unit` \
   被调用 20 次，每次添加一个单元），不要逐次罗列，聚合成一句，例如"连续 20 次调用 \
   `add_scenario_unit`，共添加 20 个作战单元，均成功"。
2. **保留具体数字和产出**：即使聚合，也要保留"几次、多少个、最终结果如何"等关键量化信息。
3. **逐字保留关键标识**：文件路径、函数名、工具名、错误消息、ID 一律原文保留，不要意译或\
   省略。
4. **每一段保持简洁**：交接文档不是流水账，是可执行信息。能让接手同事五分钟看完就开始干活。
"""

ARCHIVE_HINT_TEMPLATE = """\

本次压缩把以下工具调用结果归档到磁盘（路径相对于 session 目录）。这些是早期对话里体积较\
大的内容，已经不在你看到的这段对话里了。接手同事如果需要回看，可以在 `## 关键上下文` 一段\
里列出路径，后续轮次用 Read 工具读取即可。

{archive_listing}
"""


class Summarizer:
    def __init__(self, llm: Any, *, llm_config: LLMRequestConfig | None = None) -> None:
        self._llm = llm
        self._llm_config = llm_config

    async def summarize(
        self,
        to_summarize: list[dict[str, Any]],
        archived_files: list[ArchivedFile],
        *,
        cancel_event: asyncio.Event,
    ) -> str:
        """生成摘要。

        传输层的重试归 LLM 客户端（瞬时错误退避、断流、空响应、档位自愈都在
        ``llm/client.py`` 里，预算用尽后它抛出的 ``ProviderLLMError`` 仍是
        ``retryable=True``）。这一层只对"调用成功但没有摘要文本"做有界重试：
        这里无从判断客户端是否已经重试过，原样重放只会把一次确定性失败放大成
        N 次上游请求（#2695），而对已经用完预算的瞬时失败则是重跑整套预算。
        """
        prompt_text = self.build_user_payload(to_summarize, archived_files)
        messages = [
            {"role": "system", "content": SUMMARIZATION_SYSTEM_PROMPT},
            {"role": "user", "content": prompt_text},
        ]
        last_error: Exception | None = None
        attempts = 0
        for _ in range(_MAX_EMPTY_SUMMARY_ATTEMPTS):
            if cancel_event.is_set():
                raise asyncio.CancelledError
            attempts += 1
            try:
                response = await self._llm.complete(messages, config=self._llm_config)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                # 原样重放同一个请求不会让确定性失败变成成功，只会在上游留下
                # 一串重复的非法请求。原始异常留在 __cause__ 里，调用方的
                # exc_info 日志仍然能拿到完整堆栈。
                raise SummarizerError(
                    f"LLM summary generation failed after {attempts} "
                    f"attempt(s): {_failure_reason(exc)}"
                ) from exc
            text = _extract_text(response)
            if text.strip():
                return text
            last_error = SummarizerError("LLM returned empty response")
        raise SummarizerError(
            f"LLM summary generation failed after {attempts} attempts: "
            "模型返回了空摘要"
        ) from last_error

    def build_user_payload(
        self,
        to_summarize: list[dict[str, Any]],
        archived_files: list[ArchivedFile],
    ) -> str:
        summary_messages = [
            message for message in to_summarize if not message.get("_context")
        ]
        conversation_text = _serialize_conversation(summary_messages, archived_files)
        prompt_text = f"<conversation>\n{conversation_text}\n</conversation>\n\n{SUMMARIZATION_PROMPT}"
        if archived_files:
            listing = "\n".join(
                f"- `{archived_file.relative_path}` ({archived_file.tool_name}, {archived_file.size_bytes} bytes)"
                for archived_file in archived_files
            )
            prompt_text += ARCHIVE_HINT_TEMPLATE.format(archive_listing=listing)
        return prompt_text


def _serialize_conversation(
    messages: list[dict[str, Any]],
    archived_files: list[ArchivedFile],
) -> str:
    archived_map = _build_archived_map(messages, archived_files)
    tool_name_by_call_id = _build_tool_name_map(messages)
    lines: list[str] = []
    for message in messages:
        role = str(message.get("role") or "unknown")
        if role == "tool":
            call_id = message.get("tool_call_id")
            resolved = tool_name_by_call_id.get(call_id) if isinstance(call_id, str) else None
            name = resolved or str(message.get("name") or "tool")
            lines.append(f"[tool:{name}]")
        else:
            lines.append(f"[{role}]")
        lines.extend(_serialize_message_body(message, archived_map))
        lines.append("")
    return "\n".join(lines).rstrip()


def _build_archived_map(
    messages: list[dict[str, Any]],
    archived_files: list[ArchivedFile],
) -> dict[int, str]:
    """
    建立 message index → 归档路径的映射。必须复用 Archiver 的归档判定（_archive_payload），
    否则当"大到要归档"的条件与"实际被归档"的条件不一致时（例如大的非 RunSkillTool 结果）
    archived_iter 会错位，导致序列化时把错的路径绑给错的消息。
    """
    tool_name_by_call_id = _build_tool_name_map(messages)
    archived_paths: dict[int, str] = {}
    archived_iter = iter(archived_files)
    for index, message in enumerate(messages):
        if _archive_payload(message, tool_name_by_call_id) is None:
            continue
        archived_file = next(archived_iter, None)
        if archived_file is not None:
            archived_paths[index] = archived_file.relative_path
    return archived_paths


def _serialize_message_body(message: dict[str, Any], archived_map: dict[int, str]) -> list[str]:
    lines: list[str] = []
    content = message.get("content")
    message_index = int(message.get("_serialize_index", -1))
    if message_index in archived_map:
        lines.append(f"(archived at {archived_map[message_index]})")
    else:
        text = _stringify_content(content)
        if text:
            lines.append(text)
    tool_calls = message.get("tool_calls")
    if isinstance(tool_calls, list) and tool_calls:
        lines.append("<tool_calls>")
        for tool_call in tool_calls:
            if not isinstance(tool_call, dict):
                continue
            function = tool_call.get("function")
            if not isinstance(function, dict):
                continue
            name = function.get("name") or "unknown"
            arguments = function.get("arguments") or ""
            lines.append(f"  - {name}({_preview_text(arguments)})")
        lines.append("</tool_calls>")
    return lines


def _stringify_content(content: Any) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        text_parts = [
            str(part.get("text", ""))
            for part in content
            if isinstance(part, dict) and part.get("type") == "text"
        ]
        return "\n".join(part for part in text_parts if part)
    return json.dumps(content, ensure_ascii=False, indent=2)


def _preview_text(text: Any) -> str:
    raw = text if isinstance(text, str) else json.dumps(text, ensure_ascii=False)
    return raw if len(raw) <= 160 else f"{raw[:157]}..."


def _extract_text(response: dict[str, Any]) -> str:
    content = response.get("content", "")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(
            str(part.get("text", ""))
            for part in content
            if isinstance(part, dict) and part.get("type") == "text"
        )
    return str(content or "")


def _failure_reason(exc: BaseException) -> str:
    """给失败摘要留一行可诊断、可分享的原因。

    只保留异常类型和已归一化过的说明；provider 原文留在 ``__cause__`` 的堆栈里，
    不外流的口径与 ``compactor.py`` 里那条一致。
    """
    if isinstance(exc, ProviderLLMError):
        return f"{exc.category}: {exc.user_message}"
    return type(exc).__name__

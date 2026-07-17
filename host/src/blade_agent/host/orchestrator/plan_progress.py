"""Plan progress tracking utilities for executing mode."""

from __future__ import annotations

import asyncio
import importlib
import json
import logging
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

import yaml

from blade_agent.core.events import EventHandler, emit
from blade_agent.core.protocols.llm import LLMClient
from blade_agent.core.runtime.types import LLMRequestConfig, ToolSpec
from blade_agent.core.tracing import TRACE_SOURCE_HEADER, build_trace_headers, extract_trace_context

from .tasks import plan_data_to_tasks

PlanTrackerClientFactory = Callable[[Any], LLMClient]

logger = logging.getLogger(__name__)

PLAN_STATUS_TOOL = ToolSpec(
    name="update_plan_status",
    display_name="更新计划状态",
    description="更新 plan 中 step 的执行状态",
    parameters={
        "type": "object",
        "properties": {
            "updates": {
                "type": "array",
                "description": "状态发生变化的 step 列表。没有变化时传空数组",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": {
                            "type": "string",
                            "description": "step 的 id（如 '1', '1.1', '2.3'）",
                        },
                        "status": {
                            "type": "string",
                            "enum": ["pending", "running", "done", "failed"],
                        },
                    },
                    "required": ["id", "status"],
                },
            }
        },
        "required": ["updates"],
    },
)

_VALID_STATUSES = {"pending", "running", "done", "failed"}
_VALID_TRANSITIONS: dict[str, set[str]] = {
    "pending": {"running", "done", "failed"},
    "running": {"done", "failed"},
    "done": {"running"},
    "failed": {"running"},
}


@dataclass(slots=True)
class _UpdateRequest:
    conversation: list[dict[str, Any]]
    loop_name: str
    trigger_tool: str


def _extract_message_text(content: Any) -> str:
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if not isinstance(item, dict) or item.get("type") != "text":
                continue
            text = item.get("text")
            if isinstance(text, str) and text.strip():
                parts.append(text.strip())
        return "\n".join(parts).strip()
    return ""


class PlanProgressTracker:
    """Track and persist plan step status updates from conversation snapshots."""

    def __init__(
        self,
        plan_yaml_path: Path,
        profile: Any,
        event_handler: EventHandler,
        session_id: str,
        *,
        llm: LLMClient | None = None,
        llm_factory: PlanTrackerClientFactory | None = None,
        history_store: Any | None = None,
        trace_context: dict[str, str] | None = None,
    ) -> None:
        self._plan_yaml_path = plan_yaml_path
        self._profile = profile
        self._event_handler = event_handler
        self._session_id = session_id
        self._llm = llm
        self._llm_factory = llm_factory
        self._history_store = history_store
        self._trace_context = dict(trace_context or {})
        self._queue: asyncio.Queue[_UpdateRequest | None] = asyncio.Queue()
        self._worker_task: asyncio.Task[None] | None = None
        self._file_lock = asyncio.Lock()
        self._closed = False

    def start(self) -> None:
        if self._worker_task is None:
            self._worker_task = asyncio.create_task(self._worker())

    def schedule_update(
        self,
        conversation: list[dict[str, Any]],
        *,
        loop_name: str = "root",
        trigger_tool: str = "",
    ) -> None:
        if self._closed:
            logger.warning(
                "plan progress update ignored after finalize: source_loop=%s trigger_tool=%s",
                loop_name,
                trigger_tool,
            )
            return
        self.start()
        self._queue.put_nowait(
            _UpdateRequest(
                conversation=list(conversation),
                loop_name=loop_name,
                trigger_tool=trigger_tool,
            )
        )

    async def finalize(
        self,
        *,
        conversation: list[dict[str, Any]],
        final_output: str = "",
    ) -> None:
        if not self._closed:
            self._closed = True
            if self._worker_task is not None:
                self._queue.put_nowait(None)
        if self._worker_task is not None:
            await self._worker_task
        await self._final_pass(conversation, final_output=final_output)

    async def _worker(self) -> None:
        marker = object()
        while True:
            request = await self._queue.get()
            if request is None:
                return

            latest = request
            while True:
                try:
                    next_request: _UpdateRequest | None | object = self._queue.get_nowait()
                except asyncio.QueueEmpty:
                    next_request = marker

                if next_request is marker:
                    await self._process_safely(latest)
                    break

                if next_request is None:
                    await self._process_safely(latest)
                    return

                if next_request.loop_name == latest.loop_name:
                    latest = next_request
                    continue

                await self._process_safely(latest)
                latest = next_request

    async def _process_safely(self, request: _UpdateRequest) -> None:
        try:
            await self._process(request)
        except Exception:
            logger.warning("plan progress update failed", exc_info=True)

    async def _process(self, request: _UpdateRequest) -> None:
        plan_data, plan_text = self._read_plan()
        if not isinstance(plan_data, dict):
            return

        tracker_prompt = self._build_tracker_prompt(
            plan_text,
            is_sub_agent=request.loop_name != "root",
            loop_name=request.loop_name,
        )
        updates_payload = await self._call_llm(
            tracker_prompt,
            request.conversation,
            loop_name=request.loop_name,
        )
        updates = self._parse_updates(updates_payload)
        if not updates:
            return

        async with self._file_lock:
            latest_plan_data, _ = self._read_plan()
            if not isinstance(latest_plan_data, dict):
                return

            applied = self._apply_updates(latest_plan_data, updates)
            if not applied:
                return

            self._write_plan_atomic(latest_plan_data)
            self._persist_status_update(
                applied,
                latest_plan_data,
                trigger_tool=request.trigger_tool,
                source_loop=request.loop_name,
            )
            self._emit_status_update(applied, latest_plan_data)

    async def _final_pass(self, conversation: list[dict[str, Any]], *, final_output: str = "") -> None:
        try:
            plan_data, plan_text = self._read_plan()
            if not isinstance(plan_data, dict):
                return

            tracker_prompt = self._build_tracker_prompt(
                plan_text,
                is_sub_agent=False,
                loop_name="root",
            )
            last_assistant_text = _extract_message_text(final_output)[:2000]
            if not last_assistant_text:
                for msg in reversed(conversation):
                    if msg.get("role") != "assistant":
                        continue
                    last_assistant_text = _extract_message_text(msg.get("content"))[:2000]
                    if last_assistant_text:
                        break

            final_conversation = [
                *list(conversation),
                {
                    "role": "user",
                    "content": (
                        "智能体已完成本轮对话。请逐一审查 PLAN.yaml 中每个 step 的状态：\n"
                        "1. 对照 done_when 条件和对话内容，判断是否有 step 应从 running 变为 done\n"
                        "2. 对照对话中的失败信息，判断是否有 step 应标记为 failed\n"
                        "3. 特别关注最后几轮对话中完成的工作\n"
                        "无变化则返回空数组。\n\n"
                        f"智能体最终输出：\n{last_assistant_text}"
                    ),
                },
            ]
            updates_payload = await self._call_llm(
                tracker_prompt,
                final_conversation,
                loop_name="root",
            )
            updates = self._parse_updates(updates_payload)
            if not updates:
                return

            async with self._file_lock:
                latest_plan_data, _ = self._read_plan()
                if not isinstance(latest_plan_data, dict):
                    return

                applied = self._apply_updates(latest_plan_data, updates)
                if not applied:
                    return

                self._write_plan_atomic(latest_plan_data)
                self._persist_status_update(
                    applied,
                    latest_plan_data,
                    trigger_tool="finalize",
                    source_loop="root",
                )
                self._emit_status_update(applied, latest_plan_data)
        except Exception:
            logger.warning("plan progress finalize failed", exc_info=True)

    def _build_tracker_prompt(
        self,
        plan_text: str,
        is_sub_agent: bool,
        loop_name: str,
    ) -> str:
        prompt = f"""
你是 plan 进度追踪器。请结合完整对话上下文，判断 PLAN.yaml 中哪些 step 的状态发生了变化。

当前完整 PLAN.yaml（包含 done_when 验收标准）：
```yaml
{plan_text}
```

状态定义：
- pending: 尚未开始
- running: 正在进行中（有明确推进但尚未满足完成条件）
- done: 已完成
- failed: 执行失败，且和该 step 直接相关

判断规则：
- 只报告状态发生变化的 step，无变化时返回空数组
- 有 done_when 的 step 必须所有条件满足才能标记为 done；只满足部分条件时最多标记为 running
- 无 done_when 的 step 可以根据对话中的实际进展综合判断
- 不要因为提到某个 step、讨论计划、或描述意图就标记为 done
- 如果一个 step 明确遇到失败且与其任务直接相关，可以标记为 failed
- 父 step 可能由子 step 聚合自动完成，不要仅因为父 step 被提到就修改它

调用 update_plan_status 工具返回判断。
""".strip()
        if is_sub_agent:
            prompt = (
                f"{prompt}\n\n"
                f"这是子智能体（{loop_name}）的对话。子智能体通常只负责 plan 中的部分 step。"
                "请只判断与子智能体当前任务直接相关的 step 状态，不要更新与其任务无关的 step。"
            )
        return prompt

    async def _call_llm(
        self,
        tracker_prompt: str,
        conversation: list[dict[str, Any]],
        *,
        loop_name: str = "root",
    ) -> dict[str, Any]:
        if self._profile is None:
            return {}
        llm = self._build_llm_client()
        if llm is None:
            return {}

        history = list(conversation[1:])[-40:] if len(conversation) > 1 else []
        history = self._clip_tool_content(history)
        messages = [
            {"role": "system", "content": tracker_prompt},
            *history,
            {
                "role": "user",
                "content": "根据以上对话进展，判断 plan 中哪些 step 的状态发生了变化。",
            },
        ]
        config = LLMRequestConfig(model=self._profile.model)
        _, chat_run_id, _ = extract_trace_context(self._trace_context)
        headers = (
            build_trace_headers(
                self._session_id,
                chat_run_id,
                loop_name,
                source=str((self._trace_context or {}).get(TRACE_SOURCE_HEADER, "ui")),
            )
            if chat_run_id
            else None
        )
        from ..eval_headers import agent_id_from_loop_name, merge_eval_headers
        config = config.with_extra_headers(
            merge_eval_headers(
                headers, self._session_id,
                # plan 跟踪在哪个 loop 跑就归哪个 agent；默认 root → main
                agent_id=agent_id_from_loop_name(loop_name),
                agent_kind="main" if loop_name == "root" else "fork",
                call_role="meta:plan",
            )
        )
        result = await llm.complete(
            messages,
            tools=[
                {
                    "type": "function",
                    "function": {
                        "name": PLAN_STATUS_TOOL.name,
                        "description": PLAN_STATUS_TOOL.description,
                        "parameters": PLAN_STATUS_TOOL.parameters,
                    },
                }
            ],
            config=config,
        )
        tool_calls = result.get("tool_calls", [])
        if not tool_calls:
            return {}
        tool_call = tool_calls[0]
        arguments = tool_call.get("function", {}).get("arguments", "")
        if not arguments:
            return {}
        try:
            return json.loads(arguments)
        except json.JSONDecodeError:
            logger.warning("plan progress tracker returned invalid tool arguments")
            return {}

    def _build_llm_client(self) -> LLMClient | None:
        if self._llm is not None:
            return self._llm
        if self._llm_factory is not None:
            return self._llm_factory(self._profile)
        try:
            llm_module = importlib.import_module("blade_agent.host.llm")
        except ModuleNotFoundError:
            logger.warning(
                "plan progress tracker unavailable: blade-agent-host is not installed",
            )
            return None
        OpenAICompatLLMClient = getattr(llm_module, "OpenAICompatLLMClient", None)
        if OpenAICompatLLMClient is None:
            logger.warning(
                "plan progress tracker unavailable: blade_agent.host.llm.OpenAICompatLLMClient is missing",
            )
            return None
        return OpenAICompatLLMClient(self._profile)

    def _read_plan(self) -> tuple[dict[str, Any] | None, str]:
        if not self._plan_yaml_path.exists():
            return None, ""
        text = self._plan_yaml_path.read_text(encoding="utf-8")
        data = yaml.safe_load(text) or {}
        if not isinstance(data, dict):
            return None, text
        return data, text

    def _write_plan_atomic(self, plan_data: dict[str, Any]) -> None:
        tmp_path = self._plan_yaml_path.with_name(f"{self._plan_yaml_path.name}.tmp")
        with tmp_path.open("w", encoding="utf-8") as fh:
            yaml.safe_dump(
                plan_data,
                fh,
                allow_unicode=True,
                sort_keys=False,
            )
        tmp_path.replace(self._plan_yaml_path)

    @staticmethod
    def _clip_tool_content(
        messages: list[dict[str, Any]],
        max_content_len: int = 2000,
    ) -> list[dict[str, Any]]:
        """Truncate tool message and assistant tool_calls arguments to avoid exceeding LLM context limits."""
        result: list[dict[str, Any]] = []
        for msg in messages:
            if msg.get("role") == "tool":
                content = msg.get("content", "")
                if isinstance(content, str):
                    if len(content) > max_content_len:
                        msg = {**msg, "content": content[:max_content_len] + "\n...(truncated)"}
                elif isinstance(content, list):
                    text_parts: list[str] = []
                    omitted_image_parts = 0
                    for part in content:
                        if not isinstance(part, dict):
                            text_parts.append(str(part))
                            continue
                        part_type = str(part.get("type") or "")
                        if part_type in {"image_url", "image"}:
                            omitted_image_parts += 1
                            continue
                        if part_type == "text":
                            text_parts.append(str(part.get("text") or ""))
                            continue
                        text_parts.append(json.dumps(part, ensure_ascii=False, default=str))

                    compacted = "\n".join(text for text in text_parts if text).strip()
                    if omitted_image_parts > 0:
                        marker = f"[omitted {omitted_image_parts} image part(s)]"
                        compacted = f"{compacted}\n{marker}" if compacted else marker
                    if len(compacted) > max_content_len:
                        compacted = compacted[:max_content_len] + "\n...(truncated)"
                    msg = {**msg, "content": compacted}
            elif msg.get("role") == "assistant" and msg.get("tool_calls"):
                clipped_calls = []
                for tc in msg["tool_calls"]:
                    func = tc.get("function", {})
                    args = func.get("arguments", "")
                    if isinstance(args, str) and len(args) > max_content_len:
                        tc = {**tc, "function": {**func, "arguments": args[:max_content_len] + "...(truncated)"}}
                    clipped_calls.append(tc)
                msg = {**msg, "tool_calls": clipped_calls}
            result.append(msg)
        return result

    @staticmethod
    def _to_text(value: Any) -> str:
        if isinstance(value, str):
            return value
        return json.dumps(value, ensure_ascii=False, default=str)

    def _parse_updates(self, payload: dict[str, Any]) -> dict[str, str]:
        updates: dict[str, str] = {}
        raw_updates = payload.get("updates")
        if not isinstance(raw_updates, list):
            return {}

        for item in raw_updates:
            if not isinstance(item, dict):
                continue
            step_id = item.get("id")
            status = item.get("status")
            if not isinstance(step_id, str) or not isinstance(status, str):
                continue
            if status not in _VALID_STATUSES:
                continue
            updates[step_id] = status
        return updates

    def _apply_updates(
        self,
        plan_data: dict[str, Any],
        updates: dict[str, str],
    ) -> dict[str, str]:
        if not isinstance(plan_data.get("steps"), list):
            return {}

        steps = self._index_steps(plan_data["steps"], {})
        applied: dict[str, str] = {}
        for step_id, status in updates.items():
            step = steps.get(step_id)
            if step is None:
                logger.warning("plan progress update skipped: missing step id=%s", step_id)
                continue

            current = step.get("status")
            if not isinstance(current, str) or current not in _VALID_STATUSES:
                current = "pending"

            if current == status:
                continue

            allowed = _VALID_TRANSITIONS.get(current, set())
            if status not in allowed:
                logger.warning(
                    "plan progress transition ignored: id=%s %s -> %s",
                    step_id,
                    current,
                    status,
                )
                continue

            if current == "done" and status == "running":
                logger.warning(
                    "plan progress transition reverted: id=%s done -> running",
                    step_id,
                )

            step["status"] = status
            applied[step_id] = status

        self._propagate_parent_done(plan_data["steps"], applied)
        return applied

    def _propagate_parent_done(
        self,
        steps: list[Any],
        applied: dict[str, str],
    ) -> None:
        for step in steps:
            if not isinstance(step, dict):
                continue

            children = step.get("children")
            if not isinstance(children, list) or not children:
                continue

            self._propagate_parent_done(children, applied)
            valid_children = [child for child in children if isinstance(child, dict)]
            if not valid_children:
                continue
            all_done = all(child.get("status") == "done" for child in valid_children)
            if all_done:
                # Promote parent to done (skip if parent has its own done_when)
                if step.get("status") != "done" and not step.get("done_when"):
                    step["status"] = "done"
                    step_id = step.get("id")
                    if isinstance(step_id, str):
                        applied[step_id] = "done"
            else:
                # Demote parent from done if any child is no longer done
                if step.get("status") == "done" and not step.get("done_when"):
                    step["status"] = "running"
                    step_id = step.get("id")
                    if isinstance(step_id, str):
                        applied[step_id] = "running"

    def _emit_status_update(
        self, statuses: dict[str, str], plan_data: dict[str, Any]
    ) -> None:
        updated_plan_text = yaml.safe_dump(
            plan_data,
            allow_unicode=True,
            sort_keys=False,
        )
        emit(
            self._event_handler,
            "plan:status:update",
            self._session_id,
            statuses=statuses,
            plan_yaml=updated_plan_text,
        )
        emit(
            self._event_handler,
            "task:updated",
            self._session_id,
            tasks=plan_data_to_tasks(plan_data),
        )

    def _persist_status_update(
        self,
        statuses: dict[str, str],
        plan_data: dict[str, Any],
        *,
        trigger_tool: str,
        source_loop: str,
    ) -> None:
        if self._history_store is None:
            return
        updated_plan_text = yaml.safe_dump(
            plan_data,
            allow_unicode=True,
            sort_keys=False,
        )
        self._history_store.append(
            {
                "kind": "plan_status",
                "loop_name": "root",
                "data": {
                    "plan_yaml": updated_plan_text,
                    "statuses": dict(statuses),
                    "trigger_tool": trigger_tool,
                    "source_loop": source_loop,
                },
            }
        )

    def _index_steps(
        self,
        steps: list[Any],
        index: dict[str, dict[str, Any]],
    ) -> dict[str, dict[str, Any]]:
        for step in steps:
            if not isinstance(step, dict):
                continue
            step_id = step.get("id")
            if isinstance(step_id, str):
                index[step_id] = step
            children = step.get("children")
            if isinstance(children, list):
                self._index_steps(children, index)
        return index

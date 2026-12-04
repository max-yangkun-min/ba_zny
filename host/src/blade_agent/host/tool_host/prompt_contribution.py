"""Tool-owned System Section contribution."""

from __future__ import annotations

import threading
from collections.abc import Sequence
from html import escape
from typing import Any

from blade_agent.core.runtime.types import ToolSpec
from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import AssembleContext
from blade_agent.host.tool_host.registry import llm_visible_tool_name
from blade_agent.host.tool_intent import TOOL_INTENT_DESCRIPTION

_tool_guidance_cache: dict[tuple[tuple[str, str], ...], str] = {}
_tool_guidance_cache_lock = threading.Lock()


def build_tool_guidance(tools: Sequence[ToolSpec | dict[str, Any]]) -> str:
    if not tools:
        return ""
    cache_key = tuple(
        (
            tool.name if isinstance(tool, ToolSpec) else str(tool.get("name", "")),
            (
                tool.description
                if isinstance(tool, ToolSpec)
                else str(tool.get("description", ""))
            ),
        )
        for tool in tools
    )
    with _tool_guidance_cache_lock:
        cached = _tool_guidance_cache.get(cache_key)
    if cached is not None:
        return cached
    llm_visible_names: set[str] = set()
    lines = [
        "<tool-guidance>",
        "- 按需调用工具，避免无关查询；按角色约定发布用户可见消息也是必要动作，不因答案已知而省略",
        "- 如果一个工具足够，就不要连续试探多个等价工具",
        (
            "- 对用于表达调用意图的 `description` 字段"
            f"（不包括 `submit_result.description` 等结果摘要字段）：{TOOL_INTENT_DESCRIPTION}"
        ),
    ]
    for tool in tools:
        if isinstance(tool, ToolSpec):
            name = tool.name
            description = tool.description
        else:
            name = str(tool.get("name", ""))
            description = str(tool.get("description", ""))
        llm_name = llm_visible_tool_name(name)
        llm_visible_names.add(llm_name)
        escaped_name = escape(llm_name, quote=True)
        if description:
            lines.append(f"- `{escaped_name}`: {escape(description, quote=False)}")
        else:
            lines.append(f"- `{escaped_name}`")
    if "Read" in llm_visible_names:
        lines.append(
            '- 读取 PDF、Word、PowerPoint、Excel 先用 `Read`。小型 Office 文档会直接返回完整内容；较大或复杂的 Office 文档按 Read 指引使用 OfficeCLI，只有大量表格聚合、SQL 过滤或跨数据源关联才使用 DuckDB。大文本按 Read 指引使用 rg、jq 或 DuckDB。不要通过 offset/limit 搬运全文；只有推荐 CLI 不可用或需要自定义处理时才写有界 Python。PDF 可用 `pages="1-3"` 指定页码范围（最多 20 页）。'
        )
        # The fallback advice names Bash, so it only applies where Bash exists.
        # Telling a session without a shell to "fall back to Bash" points the
        # model at a tool the session was never given.
        if "Bash" in llm_visible_names:
            lines.extend(
                [
                    "- 查看文件内容时，优先使用 `Read` 而非 `Bash`。",
                    "- 仅在 `Read` 无法处理该格式、或需要对读取结果做自定义计算时，才回退到 `Bash`。",
                ]
            )
    if "Write" in llm_visible_names:
        lines.extend(
            [
                "- `Write` 仅支持写入纯文本格式（如 .md、.txt、.yaml、.json、.csv、.py 等），写入的内容会按字节原样保存。",
                "- 严禁用 `Write` 生成 .docx、.pdf、.xlsx、.pptx、.doc、.xls、.ppt 等二进制格式——把纯文本写入这些扩展名只会生成后缀伪造的假文件，绝不要向用户声称这是 Word/PDF/Excel 文档。",
                "- 用户要求输出 Word/Excel/PowerPoint 时，优先通过 Bash 调用 OfficeCLI 创建对应文件；先用 `officecli help` 确认命令，不要猜测语法。PDF 可由 OfficeCLI 或现有文档工具导出。",
                "- 仅当推荐 CLI 不可用时才回退到 Markdown，并明确告知用户环境限制。",
            ]
        )
    lines.extend(
        [
            "- 在 markdown 中引用工作区图片：",
            "  - 当用户上传或工具产出过图片，且其内容对回答/文档有帮助时，可在 markdown 里用标准语法 `![描述](相对路径)` 嵌入，前端会自动解析到当前 session 的工作区文件。",
            "  - 路径来源：用户消息里 `[附件: 文件名] 已上传到工作区路径: <路径>` 标签中的 `<路径>`；或你用 `Write` 工具时写入的文件路径。",
            "  - 必须使用相对路径（如 `20260413-151652.jpeg`、`figures/step1.png`），不要写绝对路径，也不要拼 `http://`、`/api/...` 等前缀。",
            "  - 不要为了凑图而引用：只在图片真的能帮助说明结论或回答用户问题时再引用；不要编造不存在的文件名。",
        ]
    )
    if "RenderHtml" in llm_visible_names:
        lines.extend(
            [
                "- 当用户需要看板、报告卡片、流程说明、对比表、分析结论摘要等适合可视化呈现的结果时，优先调用 `RenderHtml` 生成业务友好的 HTML，而不是只用纯文字描述。",
                "- `RenderHtml` 适合呈现最终结果或阶段性成果；不要为简单问答、纯文本说明、代码修改进度或无需可视化的内容调用它。",
                "- 使用 `RenderHtml` 时，文案面向非技术业务用户，避免技术术语、emoji 和开发者视角表达。",
            ]
        )
    lines.append("</tool-guidance>")
    result = "\n".join(lines)
    with _tool_guidance_cache_lock:
        if len(_tool_guidance_cache) >= 64:
            _tool_guidance_cache.clear()
        _tool_guidance_cache[cache_key] = result
    return result


def _render_plan_guidance(context: AssembleContext) -> str:
    if context.is_child_agent:
        return ""
    set_enabled = not context.is_tool_disabled("builtin:plan_set")
    guidance: list[str] = []
    if set_enabled:
        guidance.append("复杂的多步任务用 `plan_set` 建立或修改计划，简单问答直接完成。规划模式下，草稿就绪后提醒用户点击「确认并开始执行」。")
    if not context.is_tool_disabled("builtin:plan_mark"):
        guidance.append("有计划时，用 `plan_mark` 更新正在执行或已结束的步骤。")
    return " ".join(guidance)


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.section(
        name="tools:guidance",
        order=500,
        render=lambda context: build_tool_guidance(context.tools),
    )
    registry.section(
        name="tools:plan-guidance",
        order=501,
        render=_render_plan_guidance,
    )

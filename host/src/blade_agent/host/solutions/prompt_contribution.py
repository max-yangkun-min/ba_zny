"""Solution-owned System Section contributions."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from blade_agent.host.paths import to_display_cwd
from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import AssembleContext
from blade_agent.host.sessions.modes import ModeId
from blade_agent.host.solutions.constants import GENERAL_CHAT_SOLUTION_ID
from blade_agent.host.solutions.prompt_renderer import (
    PortMapping,
    SolutionRenderContext,
    render,
)

_SOLUTION_APP_UI_PROTOCOL = """\
## `.ui/state.json` — 进度面板协议（必须遵守）

你的工作界面上方有一个**进度面板**（pipeline）和**关键信息面板**（meta），它们的数据来源是你写入的 `.ui/state.json` 文件。\
**你必须通过 `Write` 工具维护这个文件，否则用户看不到任何进度。**

### 何时写入

1. **首次写入**：收到用户消息后、开始任何工作之前，**立刻**用 `Write` 写入初始状态（全部 pending）
2. **每一步开始时**：把当前步骤标为 `active`
3. **每一步完成时**：把当前步骤标为 `done`
4. **获得关键信息时**：立刻更新 `meta`（如解析出关键数据后马上写入）
5. **出错时**：把出错步骤标为 `error`

### 文件路径与写入方式

用 `Write` 写入路径 `.ui/state.json`（相对于 workspace 根目录）。

### 文件结构

```json
{
  "pipeline": [
    { "id": "<step_id>", "label": "<显示名称>", "status": "<done|active|pending|error>" }
  ],
  "meta": {
    "<key>": { "label": "<显示名称>", "value": "<显示值>", "color": "<可选: red|amber|green|blue>" }
  }
}
```

- `pipeline`：步骤数组，按执行顺序排列。`id` 和 `label` 由你的工作流程决定
- `meta`：关键信息 KV 对，展示在进度条右侧。用于向用户高亮重要数据（如截止时间、完成进度等）
- `status` 取值：`done`（绿色勾）、`active`（黄色脉冲动画）、`pending`（灰色）、`error`（红色叉）

### 重要

- **每次写入完整 JSON**，不要只写部分字段
- 忘记写入会导致用户界面的进度面板一直空白
- 这是你与用户界面之间的唯一通信渠道，比对话消息更直观"""


def normalize_sandbox_ports(
    ports: Sequence[PortMapping | dict[str, Any]],
) -> tuple[PortMapping, ...]:
    normalized: list[PortMapping] = []
    for port in ports:
        if isinstance(port, PortMapping):
            normalized.append(port)
        else:
            normalized.append(
                PortMapping(
                    container_port=int(port["container_port"]),
                    host_port=int(port["host_port"]),
                    access_url=str(port.get("access_url") or ""),
                    access_scheme=str(port.get("access_scheme") or ""),
                    access_host=str(port.get("access_host") or ""),
                )
            )
    return tuple(normalized)


def solution_template_context(
    context: AssembleContext,
) -> SolutionRenderContext:
    solution = context.solution
    role = (
        solution.role(context.biz_role_id)
        if solution is not None and context.biz_role_id
        else None
    )
    solution_version = (
        role.version
        if role is not None and role.version
        else (solution.version if solution is not None else "")
    )
    workspace_dir = context.workspace.tool_cwd
    if not workspace_dir:
        workspace_dir = (
            to_display_cwd(context.workspace.host_path, home_alias=True)
            if context.workspace.validate_host_path
            else "$HOME/智能助手工作空间/session"
        )
    return SolutionRenderContext(
        workspace_dir=workspace_dir,
        current_date=context.current_date.isoformat(),
        user_email=context.user_id or "",
        user_name="",
        session_id=context.session_id,
        solution_id=solution.id if solution is not None else "",
        solution_name=solution.name if solution is not None else "",
        solution_version=solution_version,
        mode_id=context.mode.id.value,
        mode_name=context.mode.title,
        sandbox_ports=context.sandbox_ports,
        is_child_agent=context.is_child_agent,
    )


def render_solution_instruction_body(context: AssembleContext) -> str:
    solution = context.solution
    role = (
        solution.role(context.biz_role_id)
        if solution is not None and context.biz_role_id
        else None
    )
    template = (
        role.compiled_template
        if role is not None and role.compiled_template is not None
        else (solution.compiled_template if solution is not None else None)
    )
    if (
        solution is not None
        and solution.id != GENERAL_CHAT_SOLUTION_ID
        and template is not None
    ):
        return render(template, solution_template_context(context))
    return ""


def _render_legacy_template_prompt(context: AssembleContext) -> str | None:
    return context.template.prompt if context.template is not None else None


# System-only rules from builtin/multica/roles/multica_assistant/AGENTS.md.j2,
# section "工作方式".
_MULTICA_SYSTEM_RULES = """\
- 写操作前先说明将要影响的对象和命令意图；涉及删除、归档、停止 daemon、取消任务、更新配置等操作时，需要用户明确确认。
- 不把 token、API key、cookie 或其他密钥写进命令行参数、文件、评论或任务描述。需要 token 登录时，引导用户使用交互式输入：`multica login --token=`。"""

# System-only rules from builtin/night_build/roles/default/AGENTS.md.j2,
# sections "重要注意事项" and "你应该怎么做".
# 原文分别是无序列表项和有序列表第 2 项，抽出来独立成块后统一成无序列表，
# 规则文字未改。
_NIGHT_BUILD_SYSTEM_RULES = """\
- **你只应在明确理解用户意图后才执行破坏性操作**（如 deep-clean、重装系统）
- **确认再操作**：执行前简要说明要做什么、影响范围，获得用户确认"""


def _render_multica_system_rules(context: AssembleContext) -> str | None:
    if context.solution is not None and context.solution.id == "multica":
        return _MULTICA_SYSTEM_RULES
    return None


def _render_night_build_system_rules(context: AssembleContext) -> str | None:
    if context.solution is not None and context.solution.id == "night_build":
        return _NIGHT_BUILD_SYSTEM_RULES
    return None


def _build_solution_app_ui_protocol(context: AssembleContext) -> str | None:
    if context.solution is None:
        return None
    if context.solution.layout_type != "solution-app":
        return None
    if context.mode.id != ModeId.EXECUTING:
        return None
    if context.is_child_agent:
        return None
    return _SOLUTION_APP_UI_PROTOCOL


def register_prompt_sections(
    registry: PromptRegistry,
) -> None:
    registry.section(
        name="solution:legacy-template",
        order=300,
        render=_render_legacy_template_prompt,
    )
    registry.section(
        name="solution:multica-safety",
        order=350,
        render=_render_multica_system_rules,
    )
    registry.section(
        name="solution:night-build-safety",
        order=350,
        render=_render_night_build_system_rules,
    )
    registry.section(
        name="solution:app-ui",
        order=1600,
        render=_build_solution_app_ui_protocol,
    )

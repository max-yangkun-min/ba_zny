"""Runtime-owned System Sections."""

from __future__ import annotations

from collections.abc import Collection, Sequence
from datetime import date
from html import escape
from typing import Any

from blade_agent.core.runtime.types import ToolSpec
from blade_agent.host.network_env import NetworkEnv, ServiceInfo
from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import (
    Absent,
    AssembleContext,
    ContextSource,
    ContextValue,
    Present,
    Unavailable,
)
from blade_agent.host.tool_host.registry import llm_visible_tool_name

_WEB_TOOL_NAMES = frozenset({"WebSearch", "WebFetch"})

_DATE_REMINDER_TEMPLATE = """\
<system-reminder>
# currentDate
Today's date is {date}.

IMPORTANT: this context may or may not be relevant to your tasks. You should not respond to this context unless it is highly relevant to your task.
</system-reminder>"""


def available_web_tools(
    tools: Sequence[ToolSpec | dict[str, Any]],
) -> frozenset[str]:
    """Return the web tools actually visible to the model this turn."""
    found: set[str] = set()
    for tool in tools:
        if isinstance(tool, ToolSpec):
            name = tool.name
        else:
            function = tool.get("function")
            nested = function.get("name") if isinstance(function, dict) else None
            name = str(tool.get("name") or nested or "")
        visible = llm_visible_tool_name(name)
        if visible in _WEB_TOOL_NAMES:
            found.add(visible)
    return frozenset(found)


def build_runtime_context(
    *,
    network_env: NetworkEnv,
    services: Collection[ServiceInfo] = (),
    web_tools: Collection[str] = (),
) -> str:
    lines = ["<runtime-context>"]

    if network_env == NetworkEnv.INTERNATIONAL:
        lines.append("这台机器的直连能力：可以直接访问全球互联网。")
    elif network_env == NetworkEnv.CHINA:
        lines.append(
            "这台机器的直连能力：可以直接访问国内互联网，"
            "但访问不了 Google、GitHub 等境外服务。"
        )
    else:
        lines.append(
            "这台机器的直连能力：不能直连互联网，"
            "命令行里的 curl、下载依赖包等都会失败。"
        )

    has_search = "WebSearch" in web_tools
    has_fetch = "WebFetch" in web_tools

    lines.append("")
    if has_search or has_fetch:
        usage = []
        if has_search:
            usage.append("用 WebSearch 搜索资料")
        if has_fetch:
            usage.append("用 WebFetch 读取具体网页的正文")
        lines.append("联网检索：可用。" + "，".join(usage) + "。")
        subject = "这两个工具" if len(usage) > 1 else "它"
        lines.append(f"{subject}由平台单独接管，上面的直连限制不影响。")
        if has_search:
            lines.append("搜索结果自带正文片段，多数问题看片段就能回答，不必再逐个读网页。")
            if not has_fetch:
                lines.append("当前没有 WebFetch，读不了指定网页的完整正文。")
        if has_fetch:
            lines.append(
                "WebFetch 默认可能返回近期缓存的版本，"
                "需要确认是不是最新内容时把 fresh 设为 true。"
            )
            if not has_search:
                lines.append("当前没有 WebSearch，只能读你已经知道地址的网页。")
    else:
        lines.append("联网检索：当前没有 WebSearch / WebFetch 工具。")
        lines.append("查不到的信息不要凭印象编造，如实说明。")

    online_services = [service for service in services if service.online]
    if online_services:
        lines.append("")
        lines.append("当前环境可用的周边服务：")
        for service in online_services:
            lines.append(
                f"- {service.name}（{service.url}）：{service.description}"
            )

    lines.append("</runtime-context>")
    return "\n".join(lines)


def _render_runtime_environment(context: AssembleContext) -> str:
    return build_runtime_context(
        network_env=context.network_env,
        services=context.services,
        web_tools=available_web_tools(context.tools),
    )


def build_env_keys_hint(env_keys: Sequence[str]) -> str:
    keys = sorted({str(key).strip() for key in env_keys if str(key).strip()})
    if not keys:
        return ""
    lines = [
        "<environment-variables>",
        "当前环境已配置以下变量，可在 Bash 命令中用 $变量名 引用：",
    ]
    lines.extend(f"- {escape(key, quote=False)}" for key in keys)
    lines.append("不要尝试打印或回显这些变量的值。")
    lines.append("</environment-variables>")
    return "\n".join(lines)


def build_date_reminder(today: date) -> str:
    return _DATE_REMINDER_TEMPLATE.format(date=today.strftime("%Y-%m-%d"))


def _render_workspace_snapshot(context: AssembleContext) -> str:
    from blade_agent.host.prompting.builtin.workspace import (
        build_cwd_info,
        build_workspace_tree_reminder,
    )

    parts = (
        build_cwd_info(
            context.workspace.tool_cwd or None,
            runtime_home=context.workspace.runtime_home,
            path_namespace=context.workspace.path_namespace,
        ),
        build_workspace_tree_reminder(context.workspace_tree),
        build_env_keys_hint(context.env_keys),
        build_date_reminder(context.current_date),
    )
    return "\n\n".join(part.strip() for part in parts if part and part.strip())


def _render_workspace_context(context: AssembleContext) -> Present | Absent | Unavailable:
    try:
        content = _render_workspace_snapshot(context)
    except Exception:
        return Unavailable(error_code="workspace-context-render-failed")
    if not content:
        return Absent()
    return Present(
        ContextValue(
            content=content,
            source=ContextSource(
                kind="workspace-context",
                form="snapshot",
                key="session-workspace",
            ),
            display={"title": "当前工作环境"},
        )
    )


def render_runtime_snapshot(
    context: AssembleContext,
) -> Present | Absent | Unavailable:
    try:
        content = _render_runtime_environment(context)
    except Exception:
        return Unavailable(error_code="runtime-context-render-failed")
    if not content:
        return Absent()
    return Present(
        ContextValue(
            content=content,
            source=ContextSource(
                kind="runtime-context",
                form="snapshot",
                key="session-runtime",
            ),
            display={"title": "当前工作环境"},
        )
    )


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.context(
        name="runtime-context",
        order=300,
        render=render_runtime_snapshot,
    )
    registry.context(
        name="workspace-context",
        order=310,
        render=_render_workspace_context,
    )

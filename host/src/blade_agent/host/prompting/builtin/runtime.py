"""Runtime-owned User Contexts.

Every renderer here owns exactly one atomic source. Keeping them separate is
the point: a change in the working directory must not make the model re-read
the environment variables, the directory tree or today's date.
"""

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
    ContextLoadContext,
    ContextResult,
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


def build_network_reach(network_env: NetworkEnv) -> str:
    """Describe what this machine can reach directly, without platform tools."""
    lines = ["<network-reach>"]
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
    lines.append("</network-reach>")
    return "\n".join(lines)


def build_web_capabilities(web_tools: Collection[str] = ()) -> str:
    """Describe the platform-managed search and fetch tools visible this turn."""
    has_search = "WebSearch" in web_tools
    has_fetch = "WebFetch" in web_tools

    lines = ["<web-capabilities>"]
    if has_search or has_fetch:
        usage = []
        if has_search:
            usage.append("用 WebSearch 搜索资料")
        if has_fetch:
            usage.append("用 WebFetch 读取具体网页的正文")
        lines.append("联网检索：可用。" + "，".join(usage) + "。")
        subject = "这两个工具" if len(usage) > 1 else "它"
        lines.append(f"{subject}由平台单独接管，机器本身的直连限制不影响。")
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
    lines.append("</web-capabilities>")
    return "\n".join(lines)


def build_online_services(services: Collection[ServiceInfo] = ()) -> str:
    """List the surrounding services the platform has probed as online."""
    online = [service for service in services if service.online]
    if not online:
        return ""
    lines = ["<online-services>", "当前环境可用的周边服务："]
    lines.extend(
        f"- {service.name}（{service.url}）：{service.description}"
        for service in online
    )
    lines.append("</online-services>")
    return "\n".join(lines)


def build_env_keys_hint(env_keys: Sequence[str]) -> str:
    full_baseline = bool(env_keys and env_keys[0] == "__FULL_BASELINE__")
    if full_baseline:
        env_keys = env_keys[1:]
    if len(env_keys) == 1 and env_keys[0] == "__UNCHANGED__":
        return "__UNCHANGED__"
    if len(env_keys) == 1 and env_keys[0] == "__UNAVAILABLE__":
        return "__UNAVAILABLE__"
    keys = sorted({str(key).strip() for key in env_keys if str(key).strip()})
    if not keys:
        return ""
    is_diff = any(key.startswith(("+ ", "- ")) for key in keys)
    lines = ["<environment-variables>"]
    if is_diff:
        lines.append("环境变量发生变化（+ 为新增，- 为移除）；其余变量保持不变：")
        lines.extend(f"{key[0]} {escape(key[2:], quote=False)}" for key in keys)
    else:
        lines.append("当前环境已配置以下变量，可在 Bash 命令中用 $变量名 引用：")
        lines.extend(f"{'*' if full_baseline else '-'} {escape(key, quote=False)}" for key in keys)
    lines.append("不要尝试打印或回显这些变量的值。")
    lines.append("</environment-variables>")
    return "\n".join(lines)


def build_date_reminder(today: date) -> str:
    return _DATE_REMINDER_TEMPLATE.format(date=today.strftime("%Y-%m-%d"))


def _context(
    content: str,
    *,
    kind: str,
    form: str,
    key: str,
    title: str,
) -> Present:
    return Present(
        ContextValue(
            content=content,
            source=ContextSource(kind=kind, form=form, key=key),
            display={"title": title},
        )
    )


def _atom(
    build: Any,
    *,
    kind: str,
    form: str,
    key: str,
    title: str,
    error_code: str,
) -> Any:
    """Wrap one pure builder into a Context renderer with its own identity."""

    def render(context: AssembleContext) -> ContextResult:
        try:
            content = build(context)
        except Exception:
            return Unavailable(error_code=error_code)
        if not content:
            return Absent()
        return _context(content, kind=kind, form=form, key=key, title=title)

    render.__name__ = f"render_{key.replace('-', '_')}"
    return render


render_network_reach = _atom(
    lambda context: build_network_reach(context.network_env),
    kind="platform-services",
    form="snapshot",
    key="network-reach",
    title="直连网络",
    error_code="network-reach-render-failed",
)

render_online_services = _atom(
    lambda context: build_online_services(context.services),
    kind="platform-services",
    form="snapshot",
    key="online-services",
    title="可用服务",
    error_code="online-services-render-failed",
)

render_today = _atom(
    lambda context: build_date_reminder(context.current_date),
    kind="date-info",
    form="snapshot",
    key="today",
    title="今天日期",
    error_code="date-info-render-failed",
)

render_web_capabilities = _atom(
    lambda context: build_web_capabilities(available_web_tools(context.tools)),
    kind="runtime-context",
    form="snapshot",
    key="web-capabilities",
    title="联网检索",
    error_code="web-capabilities-render-failed",
)

def _environment_variables_result(env_keys: Sequence[str]) -> ContextResult:
    try:
        content = build_env_keys_hint(env_keys)
    except Exception:
        return Unavailable(error_code="environment-variables-render-failed")
    if content == "__UNCHANGED__":
        return Unavailable(error_code="environment-variables-unchanged")
    if content == "__UNAVAILABLE__":
        return Unavailable(error_code="environment-variables-unavailable")
    if not content:
        return Absent()
    return _context(
        content,
        kind="runtime-context",
        form="diff",
        key="environment-variables",
        title="环境变量",
    )


async def load_environment_variables(
    context: ContextLoadContext,
) -> ContextResult:
    """Fetch environment keys once per run; the loader owns the read."""
    fetcher = context.services.environment_keys
    if fetcher is None:
        return Absent()
    try:
        env_keys = await fetcher(context)
    except Exception:
        return Unavailable(error_code="environment-variables-render-failed")
    return _environment_variables_result(list(env_keys))


def _build_working_directory(context: AssembleContext) -> str:
    from blade_agent.host.prompting.builtin.workspace import build_cwd_info

    return build_cwd_info(
        context.workspace.tool_cwd or None,
        runtime_home=context.workspace.runtime_home,
        path_namespace=context.workspace.path_namespace,
    )


async def load_directory_tree(context: ContextLoadContext) -> ContextResult:
    """Scan the workspace once per run; a failed scan keeps the previous tree."""
    fetcher = context.services.workspace_tree
    if fetcher is None:
        return Absent()
    try:
        scan = await fetcher(context)
    except Exception:
        return Unavailable(error_code="directory-tree-render-failed")
    # 扫描没完成 ≠ 工作区为空：前者保留上一版可见目录树，后者才允许 removed。
    if bool(getattr(scan, "scan_failed", False)):
        return Unavailable(error_code="directory-tree-render-failed")
    from blade_agent.host.prompting.builtin.workspace import (
        build_workspace_tree_reminder,
    )

    content = build_workspace_tree_reminder(getattr(scan, "tree", None))
    if not content:
        return Absent()
    return _context(
        content,
        kind="workspace-context",
        form="snapshot",
        key="directory-tree",
        title="工作区目录",
    )


render_working_directory = _atom(
    _build_working_directory,
    kind="runtime-context",
    form="snapshot",
    key="working-directory",
    title="当前工作目录",
    error_code="working-directory-render-failed",
)

async def load_group_workspace(context: ContextLoadContext) -> ContextResult:
    fetcher = context.services.group_workspace
    if fetcher is None:
        return Absent()
    try:
        content = await fetcher(context)
    except Exception:
        return Unavailable(error_code="chat-group-workspace-read-failed")
    if not content:
        return Absent()
    return _context(
        content,
        kind="runtime-context",
        form="diff",
        key="chat-group-workspace",
        title="分组与工作目录",
    )


def register_prompt_sections(registry: PromptRegistry) -> None:
    # Order bands encode how fast each atom changes: 100s barely move within a
    # session, 300s follow the sandbox image or an occasional switch, 500s can
    # change on every step the agent takes. Slow ones stay at the front of the
    # history so the provider prefix cache keeps hitting.
    registry.context(name="date-info", order=140, render=render_today)
    registry.context(name="chat-group-workspace", order=345, load=load_group_workspace, update_format="diff")
    registry.context(
        name="runtime-web-capabilities",
        order=320,
        render=render_web_capabilities,
    )
    registry.context(
        name="runtime-environment-variables",
        order=330,
        load=load_environment_variables,
    )
    registry.context(
        name="runtime-working-directory",
        order=340,
        render=render_working_directory,
    )
    registry.context(
        name="workspace-directory-tree",
        order=540,
        load=load_directory_tree,
        update_format="diff",
    )

"""Platform-owned stable System Sections."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from html import escape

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

_COMPACTION_ARCHIVE_HINT = """\
## 历史压缩归档

如果对话历史中出现 `<compaction-summary>` 段落，那是早期对话被自动压缩后的结构化摘要。\
摘要的「关键上下文」部分可能列出归档的历史工具调用结果，并提供可直接读取的完整路径。

这些归档文件是真实的历史内容，不是推测。当你需要回看早期工具结果的细节时，直接用 Read \
工具读取对应路径即可——先看摘要，只在确实需要更多细节时才回读归档。"""


def render_base_prompt(context: AssembleContext) -> str | None:
    return context.base_prompt


@dataclass(frozen=True, slots=True)
class AgentIdentityRenderer:
    agent_name: str
    agent_identity: str

    def __call__(self, _context: AssembleContext) -> str:
        return build_agent_identity(self.agent_name, self.agent_identity)


def build_agent_identity(agent_name: str, agent_identity: str = "") -> str:
    lines = [
        "<agent-identity>",
        f"你的名字是 {escape(agent_name, quote=False)}。",
        "当用户询问你是谁、你代表谁或应如何称呼你时，优先使用这个名字回答。",
    ]
    if agent_identity:
        lines.append(escape(agent_identity, quote=False))
    lines.append("</agent-identity>")
    return "\n".join(lines)


def render_compaction_archive_hint(context: AssembleContext) -> str | None:
    return _COMPACTION_ARCHIVE_HINT if context.compaction_enabled else None


def build_platform_services_context(
    *,
    request_origin: str | None,
    internal_services: Mapping[str, str] | Sequence[tuple[str, str]],
    public_services: Mapping[str, str] | Sequence[tuple[str, str]],
) -> str:
    origin = (request_origin or "").strip()
    internal = dict(internal_services)
    public = dict(public_services)
    if not origin and not internal and not public:
        return ""

    lines = ["<platform-services>"]
    lines.append(f"当前请求 origin：{escape(origin) if origin else '未取得'}")
    lines.append("后端内部地址（只供理解平台后端拓扑）：")
    if internal:
        lines.extend(
            f"- {escape(name)}: {escape(url)}"
            for name, url in internal.items()
        )
    else:
        lines.append("- 未配置")
    lines.append("浏览器公开地址（可写入页面和用户链接）：")
    if public:
        lines.extend(
            f"- {escape(name)}: {escape(url)}"
            for name, url in public.items()
        )
    else:
        lines.append("- 未配置")
    lines.extend(
        (
            "使用规则：",
            "- 浏览器代码只使用公开地址；内部地址不得写入网页、用户链接或交付配置。",
            "- Blade Hub Skill 的搜索、安装和使用仍执行 blade hub CLI，不要改成直接请求 Hub。",
            "- 连接 Blade Agent 时优先使用公开 agent；未配置时可使用当前请求 origin，不要固定拼接 8020。",
            "- Hub 和地图图床优先使用公开 hub、tile。只有当前请求为 HTTP 且明确是盒子旧拓扑时，才可用当前请求 hostname 与 8010、30022 形成候选，并在使用前请求真实资源验证。HTTPS 或验证失败时明确报告未配置。",
            "</platform-services>",
        )
    )
    return "\n".join(lines)


def render_platform_services_context(context: AssembleContext) -> ContextResult:
    content = build_platform_services_context(
        request_origin=context.request_origin,
        internal_services=context.internal_services,
        public_services=context.public_services,
    )
    if not content:
        return Absent()
    return Present(
        ContextValue(
            content=content,
            source=ContextSource(
                kind="platform-services",
                form="snapshot",
                key="platform-endpoints",
            ),
            display={"title": "平台服务"},
        )
    )


async def load_user_profile(context: ContextLoadContext) -> ContextResult:
    """User preferences loaded once per run, not refreshed mid-run."""
    fetcher = context.services.user_profile
    if fetcher is None:
        return Absent()
    try:
        content = await fetcher(context)
    except Exception:
        return Unavailable(error_code="user-profile-read-failed")
    if not content or not content.strip():
        return Absent()
    return Present(
        ContextValue(
            content=content,
            source=ContextSource(
                kind="user-profile",
                form="snapshot",
                key="profile",
            ),
            display={"title": "用户偏好"},
        )
    )


def register_prompt_sections(
    registry: PromptRegistry,
    *,
    agent_name: str,
    agent_identity: str,
) -> None:
    from blade_agent.host.prompting.builtin.runtime import (
        render_network_reach,
        render_online_services,
    )

    registry.section(name="platform:base", order=100, render=render_base_prompt)
    # Slow band (100s): endpoints, direct reachability and probed services all
    # follow the deployment environment, not anything the agent does. Direct
    # network reach lives here rather than with the runtime atoms because it
    # tracks the host machine, even though it is read at runtime.
    registry.context(
        name="platform-services",
        order=110,
        render=render_platform_services_context,
    )
    registry.context(
        name="platform-network-reach",
        order=120,
        render=render_network_reach,
    )
    registry.context(
        name="platform-online-services",
        order=130,
        render=render_online_services,
    )
    registry.section(
        name="agent:identity",
        order=200,
        render=AgentIdentityRenderer(
            agent_name=agent_name,
            agent_identity=agent_identity,
        ),
    )
    registry.section(
        name="compaction:archive-guidance",
        order=700,
        render=render_compaction_archive_hint,
    )
    # 用户偏好过去是 system section，每个 LLM 往返重新读取；现在与其它动态来源
    # 一起在运行启动时并行加载一次，运行内固定。
    registry.context(
        name="user-profile",
        order=1400,
        load=load_user_profile,
    )

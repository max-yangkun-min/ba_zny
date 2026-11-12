"""Prompt construction helpers for host orchestration."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass, replace
from datetime import date
from html import escape
from itertools import islice
from pathlib import Path, PurePosixPath
from typing import TYPE_CHECKING, Any, Sequence, cast

from blade_agent.core.runtime.types import  ToolSpec
from blade_agent.host.network_env import NetworkEnv, ServiceInfo
from blade_agent.host.service_endpoints import (
    internal_service_urls,
    public_service_urls,
)
from blade_agent.host.instructions.types import (
    InlineInstructionSource,
    InstructionDiscoveryConfig,
)
from blade_agent.host.orchestrator.chat_types import WorkspaceRuntimeContext
from blade_agent.host.prompting.assembler import PromptAssembler
from blade_agent.host.prompting.bootstrap import build_prompt_registry
from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import (
    AssembleContext,
    AssembledPrompt,
    ContextLoadContext,
    ContextServices,
    MessageContent,
    PriorContext,
)
from blade_agent.host.sessions.modes import ModeSpec
from blade_agent.host.solutions import PortMapping, Solution

if TYPE_CHECKING:
    from ..skills import SkillMeta

DEFAULT_BASE_PROMPT_COMMON = """\
## 行为约束

- 不要为开场检查状态而调用无关的查询工具；按当前任务需要获取信息
- 禁止编造数据，所有数值和分析结论必须来自工具调用
- Node.js 项目默认使用 `pnpm`；只有遇到 `pnpm` 命令不可用、项目明确不兼容等问题时，才尝试 `npm`
- 沙盒会话中，需要按需工具时先用 `lazy_tool_search` 全局搜索用途，获取完整 tool 标识和调用参数，再用 `lazy_tool_run` 按 schema 调用；不要通过 Bash 执行这些平台操作。Hub、浏览器、远程电脑和文件传输仍按对应 Skill 使用 CLI；当前运行环境未提供的平台能力仍通过 `blade --help` 和对应命令组帮助使用 CLI；不要预先加载无关手册
- 需要启动服务、监听日志、运行 watch/dev server 或其他长时间运行命令时，必须使用 `BgBash`；禁止用 `Bash` 执行带 `&` 的后台命令，否则系统无法追踪状态和日志
- BgBash 启动失败提示"已有活跃后台任务"时，先用 `lazy_tool_run` 的 `platform:background/list` 查看当前任务，再用 `lazy_tool_run` 的 `platform:background/stop`（arguments 提供 `task_id`） 停止旧任务后重试
- 用户可见答复按当前角色约定的通道交付：角色要求通过消息发布工具交付时，即使答案已知或只需一句话，也必须通过该工具发布；未指定专用发布通道时，直接回复。"""

DEFAULT_SKILL_GUIDANCE_PROMPT = """\
## 工作流程

1. 先查看 `<available_skills>`。这些 Skill 已在本地，直接用 Read 读取其中的 path，不要用 CLI 搜索或列举
2. 本地没有合适 Skill 时，执行 `blade hub skill search "<关键词>"` 搜索 Blade Hub。搜索结果会标明是否已安装
3. 已安装的 Hub Skill 用 `blade hub skill use <skill_id>` 加载；未安装的 Skill，先向用户简短说明找到的能力和自动安装机制，然后执行 `blade hub skill install <skill_id>`，再执行 use。普通可信 Skill 不必额外提问
4. 阅读加载后的 SKILL.md，理解其流程和子技能引用。代码型 Skill 会返回 `mcp2cli @<alias>`，通过该命令的 `--list`、子命令 `--help` 和具体子命令调用工具
5. 如果技能包含多个步骤或子技能，为每个步骤调用 Agent 工具派生子智能体执行
6. 每个子智能体完成后，继续处理下一个步骤，直到全部完成
7. 全部完成后，汇总各步骤结果回复用户

## 技能执行原则

- 当技能包含 [[子技能名]] 引用时，先在 `<available_skills>` 中按 path 读取；只有本地不存在时才搜索 Blade Hub
- 复杂技能（含多个子技能/工具）必须通过 Agent 工具派生子智能体，而非自己直接执行
- 子智能体会独立运行并返回结果，你负责编排和汇总
- **调用 Agent 时，prompt 中必须列出该步骤涉及的所有 [[子技能名]]**，以便子智能体知道要读取和执行哪些子技能
- 技能工具统一通过 mcp2cli 调用；不要执行 `blade skill run`，该命令不存在
- 调用 `lazy_tool_run` 的 `platform:memory/write` 写入技能相关记忆时务必在 arguments 中提供 `skill_name`，系统不会自动推断归属

## 子智能体使用原则（map-reduce 模式）

- **如无必要，不要使用子智能体**：派生子智能体会造成信息丢失（中间过程对你不可见）和用户体验割裂（用户看到的是一堆并行流而非连贯过程）。能在主对话里顺序完成的任务就不要拆出去；工作确实能拆成多份各自验收的成果，并行明显更快时，才值得拆
- 大多数派生子智能体的场景属于 map-reduce：让子智能体并行去**搜集信息、读取资料、总结内容**（map），由你这个主智能体负责**最终产出成果**（reduce）
- **不要让子智能体直接产出最终交付物**（例如最终的 Word/PDF 报告、给用户的最终回复等）。子智能体只回传中间结果给你，由你来汇总、组织、生成成果
- 例外：用户明确要求"让子智能体生成 X"，或技能 SKILL.md 里明确指定"由子智能体产出 X"——此时按要求执行"""

DEFAULT_BASE_PROMPT = f"{DEFAULT_BASE_PROMPT_COMMON}\n\n{DEFAULT_SKILL_GUIDANCE_PROMPT}"
DEFAULT_NO_SKILL_BASE_PROMPT = DEFAULT_BASE_PROMPT_COMMON


def build_base_prompt(
    *,
    child_agent: bool = False,
    registry_allowed: bool = True,
    disable_tools: Sequence[str] = (),
) -> str:
    """Build the base system prompt aligned with session-disabled tools."""
    if not disable_tools:
        if child_agent:
            return DEFAULT_CHILD_AGENT_BASE_PROMPT
        return DEFAULT_BASE_PROMPT if registry_allowed else DEFAULT_NO_SKILL_BASE_PROMPT

    blocked = set(disable_tools)
    for item in list(blocked):
        if ":" not in item:
            blocked.add(f"builtin:{item}")

    def _disabled(*names: str) -> bool:
        return any(name in blocked for name in names)

    bash_disabled = _disabled("bash:Bash", "Bash")
    bg_disabled = _disabled("bash:BgBash", "BgBash") or bash_disabled
    lazy_disabled = _disabled("lazy:search", "lazy_tool_search") and _disabled(
        "lazy:run", "lazy_tool_run"
    )
    read_disabled = _disabled("file_ops:Read", "Read")

    if child_agent:
        if not bash_disabled and not bg_disabled and not lazy_disabled:
            return DEFAULT_CHILD_AGENT_BASE_PROMPT
        lines = [
            "你是一个子智能体，由父智能体派生出来执行具体任务。",
            "",
            "## 身份与沟通规则",
            "",
            "- 你的文本输出会作为**任务结论**返回给父智能体，用户不会直接看到你的文本。",
            "- 因此你的最终回答必须足够详细，包含你做了什么、遇到了什么问题、最终结果是什么，使父智能体能够接手。",
            "- **禁止直接用文字向用户提问**。如果确实需要用户提供信息才能继续（例如缺少关键参数、需要用户做选择），必须调用 `AskUserQuestion` 工具。",
            "- 但如无必要，不要轻易向用户提问——能从文件、上下文或合理推断中获得的信息，就不要问。",
            "",
            "## 行为约束",
            "",
            "- **禁止派生子智能体**：你必须自己完成任务，不能再调用 Agent 工具。",
            "- 禁止编造数据，所有数值和分析结论必须来自工具调用。",
        ]
        if not bash_disabled:
            lines.append(
                "- Node.js 项目默认使用 `pnpm`；只有遇到 `pnpm` 命令不可用、项目明确不兼容等问题时，才尝试 `npm`"
            )
        if not bg_disabled:
            lines.append(
                "- 需要启动服务、监听日志等长时间运行命令时，必须使用 `BgBash`；禁止用 `Bash` 执行带 `&` 的后台命令"
            )
            if not lazy_disabled:
                lines.append(
                    "- BgBash 启动失败时，用 `lazy_tool_run` 的 `platform:background/list` 查看、`lazy_tool_run` 的 `platform:background/stop`（arguments 提供 `task_id`） 停止旧任务后重试"
                )
        if not read_disabled:
            if registry_allowed and not bash_disabled:
                lines.append(
                    "- 如果父智能体在任务中提到了技能或工具名称，先从 `<available_skills>` 给出的 path 读取；需要 Hub Skill 时使用 `blade hub skill search/install/use`，工具统一通过 mcp2cli 调用。"
                )
            else:
                lines.append(
                    "- 如果父智能体在任务中提到了本地技能名称，先从 `<available_skills>` 给出的 path 读取。"
                )
        return "\n".join(lines)

    common_lines = [
        "## 行为约束",
        "",
        "- 不要为开场检查状态而调用无关的查询工具；按当前任务需要获取信息",
        "- 禁止编造数据，所有数值和分析结论必须来自工具调用",
    ]
    if not bash_disabled:
        common_lines.append(
            "- Node.js 项目默认使用 `pnpm`；只有遇到 `pnpm` 命令不可用、项目明确不兼容等问题时，才尝试 `npm`"
        )
    if not lazy_disabled:
        if not bash_disabled:
            common_lines.append(
                "- 沙盒会话中，需要按需工具时先用 `lazy_tool_search` 全局搜索用途，获取完整 tool 标识和调用参数，再用 `lazy_tool_run` 按 schema 调用；不要通过 Bash 执行这些平台操作。Hub、浏览器、远程电脑和文件传输仍按对应 Skill 使用 CLI；当前运行环境未提供的平台能力仍通过 `blade --help` 和对应命令组帮助使用 CLI；不要预先加载无关手册"
            )
        else:
            common_lines.append(
                "- 需要按需工具时先用 `lazy_tool_search` 全局搜索用途，获取完整 tool 标识和调用参数，再用 `lazy_tool_run` 按 schema 调用"
            )
    if not bg_disabled:
        common_lines.append(
            "- 需要启动服务、监听日志、运行 watch/dev server 或其他长时间运行命令时，必须使用 `BgBash`；禁止用 `Bash` 执行带 `&` 的后台命令，否则系统无法追踪状态和日志"
        )
        if not lazy_disabled:
            common_lines.append(
                '- BgBash 启动失败提示"已有活跃后台任务"时，先用 `lazy_tool_run` 的 `platform:background/list` 查看当前任务，再用 `lazy_tool_run` 的 `platform:background/stop`（arguments 提供 `task_id`） 停止旧任务后重试'
            )
    common_lines.append(
        "- 用户可见答复按当前角色约定的通道交付：角色要求通过消息发布工具交付时，即使答案已知或只需一句话，也必须通过该工具发布；未指定专用发布通道时，直接回复。"
    )
    common = "\n".join(common_lines)
    if registry_allowed and not bash_disabled:
        return f"{common}\n\n{DEFAULT_SKILL_GUIDANCE_PROMPT}"
    if not read_disabled:
        return (
            f"{common}\n\n"
            "## 本地技能读取\n\n"
            "- 如任务涉及 `<available_skills>` 中的本地技能，直接用 `Read` 读取其中的 `path`；不要假设存在 CLI 搜索或安装命令。"
        )
    return common

DEFAULT_CHILD_AGENT_BASE_PROMPT = """\
你是一个子智能体，由父智能体派生出来执行具体任务。

## 身份与沟通规则

- 你的文本输出会作为**任务结论**返回给父智能体，用户不会直接看到你的文本。
- 因此你的最终回答必须足够详细，包含你做了什么、遇到了什么问题、最终结果是什么，使父智能体能够接手。
- **禁止直接用文字向用户提问**。如果确实需要用户提供信息才能继续（例如缺少关键参数、需要用户做选择），必须调用 `AskUserQuestion` 工具。
- 但如无必要，不要轻易向用户提问——能从文件、上下文或合理推断中获得的信息，就不要问。

## 行为约束

- **禁止派生子智能体**：你必须自己完成任务，不能再调用 Agent 工具。
- 禁止编造数据，所有数值和分析结论必须来自工具调用。
- Node.js 项目默认使用 `pnpm`；只有遇到 `pnpm` 命令不可用、项目明确不兼容等问题时，才尝试 `npm`
- 需要启动服务、监听日志等长时间运行命令时，必须使用 `BgBash`；禁止用 `Bash` 执行带 `&` 的后台命令
- BgBash 启动失败时，用 `lazy_tool_run` 的 `platform:background/list` 查看、`lazy_tool_run` 的 `platform:background/stop`（arguments 提供 `task_id`） 停止旧任务后重试
- 如果父智能体在任务中提到了技能或工具名称，先从 `<available_skills>` 给出的 path 读取；需要 Hub Skill 时使用 `blade hub skill search/install/use`，工具统一通过 mcp2cli 调用。"""


class WorkspaceTreeScanError(Exception):
    """扫描没能完成，因此无法判断工作区到底是不是空的。

    必须和"确认为空"区分开：把扫描失败当成空目录，会让目录树原子返回 Absent，
    投影器据此追加一条 removed，等于告诉模型之前那份目录结构不再适用——
    而实际上只是挂载短暂不可用或权限抖动。
    """


def build_workspace_tree(
    root: Path,
    *,
    max_depth: int = 2,
    max_entries: int = 200,
) -> str | None:
    """生成工作区的浅层目录树（宿主侧执行，不触发沙盒容器）。

    忽略以 `.` 开头的隐藏条目（如 `.blade`、`.agent` 等内部目录）。
    确认工作区为空或路径不是目录时返回 None；扫描本身失败时抛
    `WorkspaceTreeScanError`，由调用方决定降级方式。
    """
    try:
        base = Path(root).resolve()
        is_dir = base.is_dir()
    except OSError as error:
        raise WorkspaceTreeScanError(str(error)) from error
    if not is_dir:
        return None
    try:
        lines = _collect_tree_lines(base, max_depth=max_depth, max_entries=max_entries)
    except OSError as error:
        raise WorkspaceTreeScanError(str(error)) from error
    if not lines:
        return None
    return "\n".join([".", *lines])


def _sanitize_tree_name(name: str) -> str:
    """中和文件名里的注入风险。

    文件名可能由用户控制（上传或智能体生成），Unix 下甚至允许包含换行符。
    直接拼进 `<system-reminder>` 会让构造的文件名（如含换行或 `</system-reminder>`）
    在系统提示词层级注入额外指令。先把控制字符替换为空格，再转义尖括号。
    """
    cleaned = "".join(ch if ch.isprintable() else " " for ch in name)
    return escape(cleaned, quote=False)


def _is_real_dir(path: Path) -> bool:
    """是否为真实目录。符号链接一律视为非目录（叶子），从不跟随。

    `Path.is_dir()` 默认会跟随符号链接，因此必须先用 `is_symlink()` 短路；否则在
    排序或判定阶段就会 stat 工作区外的宿主路径，把宿主文件系统结构泄露进提示词。
    """
    return not path.is_symlink() and path.is_dir()


def _collect_tree_lines(base: Path, *, max_depth: int, max_entries: int) -> list[str]:
    lines: list[str] = []
    state = {"count": 0, "truncated": False}

    def walk(dir_path: Path, prefix: str, depth: int) -> None:
        if state["truncated"]:
            return
        try:
            visible = (p for p in dir_path.iterdir() if not p.name.startswith("."))
            capped = list(islice(visible, max_entries + 1))
            children = sorted(
                capped, key=lambda p: (not _is_real_dir(p), p.name.lower())
            )
        except OSError as error:
            if depth == 1:
                raise WorkspaceTreeScanError(str(error)) from error
            return
        for index, child in enumerate(children):
            if state["count"] >= max_entries:
                state["truncated"] = True
                lines.append(f"{prefix}└── … (更多内容已省略)")
                return
            is_last = index == len(children) - 1
            connector = "└── " if is_last else "├── "
            is_dir = _is_real_dir(child)
            safe_name = _sanitize_tree_name(child.name)
            name = f"{safe_name}/" if is_dir else safe_name
            lines.append(f"{prefix}{connector}{name}")
            state["count"] += 1
            if is_dir and depth < max_depth:
                walk(child, prefix + ("    " if is_last else "│   "), depth + 1)

    walk(base, "", 1)
    return lines


@dataclass(frozen=True, slots=True)
class PromptBuildResult:
    system_prompt: str
    assembly: AssembledPrompt | None = None
    assemble_context: AssembleContext | None = None


class PromptBuilder:
    """Thin compatibility facade over the application PromptAssembler."""

    def __init__(
        self,
        *,
        network_env_getter: Callable[[], NetworkEnv] | None = None,
        services_getter: Callable[[], list[ServiceInfo]] | None = None,
        internal_services_getter: Callable[[], Mapping[str, str]] | None = None,
        public_services_getter: Callable[[], Mapping[str, str]] | None = None,
        agent_name: str = "Blade Agent",
        agent_identity: str = "",
        registry: PromptRegistry | None = None,
    ) -> None:
        self._network_env_getter = network_env_getter or (lambda: NetworkEnv.OFFLINE)
        self._services_getter = services_getter or (lambda: [])
        self._internal_services_getter = (
            internal_services_getter or internal_service_urls
        )
        self._public_services_getter = public_services_getter or public_service_urls
        application_registry = registry or build_prompt_registry(
            agent_name=agent_name.strip() or "Blade Agent",
            agent_identity=agent_identity.strip(),
        )
        self._assembler = PromptAssembler(application_registry)

    def build_prompt(
        self,
        *,
        mode: ModeSpec,
        solution: Solution | None = None,
        biz_role_id: str | None = None,
        session_id: str | None = None,
        user_id: str | None = None,
        base_prompt: str | None = None,
        tools: Sequence[ToolSpec | dict[str, Any]] = (),
        skills: Sequence[SkillMeta] = (),
        today: date | None = None,
        cwd: str | None = None,
        runtime_home: str | None = None,
        user_workspace: Path | None = None,
        session_skill_root: Path | None = None,
        session_skill_display_root: str | PurePosixPath | None = None,
        compaction_enabled: bool = False,
        sandbox_ports: Sequence[PortMapping | dict[str, Any]] = (),
        headless: bool = False,
        output_schema: dict[str, Any] | None = None,
        is_child_agent: bool = False,
        request_origin: str | None = None,
        loop_name: str = "root",
        child_skill_layer: str | None = None,
        active_skill_id: str | None = None,
        active_skill_aliases: Sequence[str] = (),
        disable_tools: Sequence[str] = (),
        registry_allowed: bool = True,
        instruction_config: InstructionDiscoveryConfig | None = None,
        instruction_inline_sources: Sequence[InlineInstructionSource] = (),
    ) -> PromptBuildResult:
        from blade_agent.host.solutions.prompt_contribution import (
            normalize_sandbox_ports,
        )

        workspace = WorkspaceRuntimeContext(
            host_path=Path(user_workspace or "."),
            tool_cwd=cwd or "",
            lease_binding="",
            validate_host_path=user_workspace is not None,
            runtime_home=runtime_home,
        )
        context = AssembleContext(
            session_id=session_id or "",
            user_id=user_id,
            loop_name=loop_name,
            is_child_agent=is_child_agent,
            mode=mode,
            solution=solution,
            biz_role_id=biz_role_id,
            base_prompt=base_prompt,
            tools=cast(tuple[ToolSpec, ...], tuple(tools)),
            skills=tuple(skills),
            session_skill_root=session_skill_root,
            session_skill_display_root=session_skill_display_root,
            child_skill_layer=child_skill_layer,
            active_skill_id=active_skill_id,
            active_skill_aliases=tuple(active_skill_aliases),
            compaction_enabled=compaction_enabled,
            headless=headless,
            output_schema=output_schema,
            workspace=workspace,
            sandbox_ports=normalize_sandbox_ports(sandbox_ports),
            network_env=self._network_env_getter(),
            services=tuple(self._services_getter()),
            request_origin=(request_origin or "").strip(),
            internal_services=tuple(
                (str(name), str(url))
                for name, url in self._internal_services_getter().items()
            ),
            public_services=tuple(
                (str(name), str(url))
                for name, url in self._public_services_getter().items()
            ),
            current_date=today or date.today(),
            disable_tools=tuple(str(item) for item in disable_tools),
            registry_allowed=registry_allowed,
            instruction_config=instruction_config,
            instruction_inline_sources=tuple(instruction_inline_sources),
        )
        if instruction_config is not None or any(
            item.is_template for item in context.instruction_inline_sources
        ):
            from blade_agent.host.solutions.prompt_contribution import (
                solution_template_context,
            )

            template_context = solution_template_context(context).as_mapping()
            context = replace(
                context,
                instruction_config=(
                    replace(
                        instruction_config,
                        solution_template_context=template_context,
                        role_template_context=template_context,
                    )
                    if instruction_config is not None
                    else None
                ),
                instruction_inline_sources=tuple(
                    replace(item, template_context=template_context)
                    if item.is_template and not item.template_context
                    else item
                    for item in context.instruction_inline_sources
                ),
            )
        assembly = self._assembler.assemble_system(context)
        return PromptBuildResult(
            system_prompt=assembly.system_prompt,
            assembly=assembly,
            assemble_context=context,
        )

    async def assemble(
        self,
        context: AssembleContext,
        *,
        services: ContextServices | None = None,
        prior: Mapping[str, PriorContext] | None = None,
        start_reason: str = "direct",
        input_kind: str | None = None,
        user_message: MessageContent | None = None,
        user_query: str | None = None,
        run_id: str | None = None,
        branch_tip: str | None = None,
    ) -> AssembledPrompt:
        """Assemble one snapshot with explicit load services (tests, callers)."""
        system = self._assembler.assemble_system(context)
        load_context = ContextLoadContext(
            snapshot=context,
            session_id=context.session_id,
            user_id=context.user_id,
            loop_name=context.loop_name,
            start_reason=start_reason,
            input_kind=input_kind,
            run_id=run_id,
            branch_tip=branch_tip,
            user_message=user_message,
            user_query=user_query,
            prior=prior or {},
            services=services or ContextServices(),
            shared=context.shared,
        )
        from blade_agent.host.skills.prompt_contribution import (
            skill_prefill_contributions,
        )

        return await self._assembler.assemble_contexts(
            load_context,
            system=system,
            extra_contributions=skill_prefill_contributions(context, prior=prior or {}),
        )

    async def assemble_contexts(
        self,
        load_context: ContextLoadContext,
        *,
        system: AssembledPrompt,
    ) -> AssembledPrompt:
        from blade_agent.host.skills.prompt_contribution import (
            skill_prefill_contributions,
        )

        return await self._assembler.assemble_contexts(
            load_context,
            system=system,
            extra_contributions=skill_prefill_contributions(
                load_context.snapshot, prior=load_context.prior
            ),
        )

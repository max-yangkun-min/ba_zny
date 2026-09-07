"""Prompt construction helpers for host orchestration."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass, replace
from datetime import date
from html import escape
from itertools import islice
from pathlib import Path, PurePosixPath
from typing import TYPE_CHECKING, Any, Sequence, cast

from blade_agent.core.runtime.types import PathNamespace, ToolSpec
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
from blade_agent.host.prompting.types import AssembleContext, AssembledPrompt
from blade_agent.host.sessions.modes import ModeSpec
from blade_agent.host.sessions.templates import SessionTemplate
from blade_agent.host.solutions import PortMapping, Solution

if TYPE_CHECKING:
    from ..skills import SkillMeta

DEFAULT_BASE_PROMPT_COMMON = """\
## 行为约束

- 不要在开场时调用任何工具来"检查状态"，只在确实需要信息时才调用
- 禁止编造数据，所有数值和分析结论必须来自工具调用
- Node.js 项目默认使用 `pnpm`；只有遇到 `pnpm` 命令不可用、项目明确不兼容等问题时，才尝试 `npm`
- Blade 平台能力统一通过 `blade` CLI 提供。需要平台操作时，先用 `blade --help` 发现命令组，再用 `blade <命令组> --help` 查看当前需要的说明；不要预先加载无关命令手册
- 需要启动服务、监听日志、运行 watch/dev server 或其他长时间运行命令时，必须使用 `BgBash`；禁止用 `Bash` 执行带 `&` 的后台命令，否则系统无法追踪状态和日志
- BgBash 启动失败提示"已有活跃后台任务"时，先用 `blade bg list` 查看当前任务，再用 `blade bg stop <task_id>` 停止旧任务后重试
- **询问用户时必须使用 `AskUserQuestion` 工具**：任何需要用户做选择、确认方向、澄清需求或提供信息的场景，都必须调用 `AskUserQuestion` 工具，禁止用纯文字提问。只有当用户的消息明显不需要选择题时（例如简单问好、明确的一次性指令、任务执行完成后的结果汇报），才用纯文字回复。"""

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
- 与某技能相关的记忆写入时务必带 `--skill <技能名>`（blade memory write），系统不会自动推断归属

## 子智能体使用原则（map-reduce 模式）

- **如无必要，不要使用子智能体**：派生子智能体会造成信息丢失（中间过程对你不可见）和用户体验割裂（用户看到的是一堆并行流而非连贯过程）。能在主对话里顺序完成的任务就不要拆出去；工作确实能拆成多份各自验收的成果，并行明显更快时，才值得拆
- 大多数派生子智能体的场景属于 map-reduce：让子智能体并行去**搜集信息、读取资料、总结内容**（map），由你这个主智能体负责**最终产出成果**（reduce）
- **不要让子智能体直接产出最终交付物**（例如最终的 Word/PDF 报告、给用户的最终回复等）。子智能体只回传中间结果给你，由你来汇总、组织、生成成果
- 例外：用户明确要求"让子智能体生成 X"，或技能 SKILL.md 里明确指定"由子智能体产出 X"——此时按要求执行"""

DEFAULT_BASE_PROMPT = f"{DEFAULT_BASE_PROMPT_COMMON}\n\n{DEFAULT_SKILL_GUIDANCE_PROMPT}"
DEFAULT_NO_SKILL_BASE_PROMPT = DEFAULT_BASE_PROMPT_COMMON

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
- BgBash 启动失败时，用 `blade bg list` 查看、`blade bg stop <task_id>` 停止旧任务后重试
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
            # 先用 islice 限制读取量再排序：避免某个目录条目极多时把整个目录读进来
            # 全量 stat + 排序。多读一条用于判断是否需要「省略」标记。
            visible = (p for p in dir_path.iterdir() if not p.name.startswith("."))
            capped = list(islice(visible, max_entries + 1))
            children = sorted(
                capped, key=lambda p: (not _is_real_dir(p), p.name.lower())
            )
        except OSError as error:
            # 根目录列不出来 = 整次扫描没完成，必须往上抛：吞掉会让上层拿到空
            # 结果，当成"工作区已确认为空"去追加 removed。
            # 子目录列不出来是另一回事，那时根目录已经读到了，少一层子节点仍是
            # 一份真实的树，不该让整棵树降级。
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
    user_message_injections: tuple[str, ...]
    assembly: AssembledPrompt | None = None
    assemble_context: AssembleContext | None = None


def _build_memory_reminder(memory: str | None) -> str:
    if not memory or not memory.strip():
        return ""
    return f"<system-reminder>\n{memory.strip()}\n</system-reminder>"


def _build_auto_search_reminder(skills: Sequence[SkillMeta]) -> str:
    if not skills:
        return ""
    lines = [
        "<system-reminder>",
        "<skills>",
    ]
    for skill in skills:
        skill_id = escape(skill.skill_id, quote=True)
        description = escape(str(skill.description or ""), quote=False)
        installed = getattr(skill, "installed", None) is True
        status = "已安装" if installed else "未安装"
        action = (
            f"blade hub skill use {skill_id}"
            if installed
            else f"blade hub skill install {skill_id}"
        )
        lines.append(
            f'  <skill id="{skill_id}" source="Blade Hub" status="{status}" '
            f'action="{action}">{description}</skill>'
        )
    lines.extend(
        [
            "</skills>",
            "<instructions>",
            "- status=已安装：执行 action 加载到当前会话",
            "- status=未安装：先简短告诉用户系统可以自动安装该能力，再执行 action；安装后继续执行 blade hub skill use <skill_id>",
            "- 如果这些结果相关，请优先继续探索 skill registry，而不是立刻反问用户",
            "- 如果结果不相关，可忽略此提醒",
            "</instructions>",
            "</system-reminder>",
        ]
    )
    return "\n".join(lines)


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
        template: SessionTemplate | None = None,
        solution: Solution | None = None,
        biz_role_id: str | None = None,
        session_id: str | None = None,
        user_id: str | None = None,
        base_prompt: str | None = None,
        tools: Sequence[ToolSpec | dict[str, Any]] = (),
        skills: Sequence[SkillMeta] = (),
        memory: str | None = None,
        today: date | None = None,
        auto_search_skills: Sequence[SkillMeta] = (),
        cwd: str | None = None,
        runtime_home: str | None = None,
        path_namespace: str = "sandbox",
        user_workspace: Path | None = None,
        session_skill_root: Path | None = None,
        session_skill_display_root: str | PurePosixPath | None = None,
        workspace_tree: str | None = None,
        workspace_tree_scan_failed: bool = False,
        compaction_enabled: bool = False,
        available_env_keys: Sequence[str] = (),
        sandbox_agents_md: str | None = None,
        sandbox_ports: Sequence[PortMapping | dict[str, Any]] = (),
        headless: bool = False,
        output_schema: dict[str, Any] | None = None,
        is_child_agent: bool = False,
        user_profile: str | None = None,
        request_origin: str | None = None,
        loop_name: str = "root",
        child_skill_layer: str | None = None,
        instruction_config: InstructionDiscoveryConfig | None = None,
        instruction_inline_sources: Sequence[InlineInstructionSource] = (),
        connected_computers: str | None = None,
        knowledge_bases: str | None = None,
        project_instruction: tuple[str, str] | None = None,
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
            path_namespace=cast(PathNamespace, path_namespace),
        )
        inline_instructions = list(instruction_inline_sources)
        if project_instruction is not None:
            project_id, project_text = project_instruction
            if project_text.strip():
                inline_instructions.append(
                    InlineInstructionSource(
                        source_path=f"chat-project:{project_id}",
                        agent_visible_path="项目指令",
                        scope="workspace",
                        content=project_text,
                    )
                )
        context = AssembleContext(
            session_id=session_id or "",
            user_id=user_id,
            loop_name=loop_name,
            is_child_agent=is_child_agent,
            mode=mode,
            solution=solution,
            biz_role_id=biz_role_id,
            template=template,
            base_prompt=base_prompt,
            tools=cast(tuple[ToolSpec, ...], tuple(tools)),
            skills=tuple(skills),
            session_skill_root=session_skill_root,
            session_skill_display_root=session_skill_display_root,
            child_skill_layer=child_skill_layer,
            compaction_enabled=compaction_enabled,
            headless=headless,
            output_schema=output_schema,
            workspace=workspace,
            workspace_tree=workspace_tree,
            workspace_tree_scan_failed=workspace_tree_scan_failed,
            connected_computers=connected_computers,
            knowledge_bases=knowledge_bases,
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
            env_keys=tuple(available_env_keys),
            user_profile=user_profile,
            current_date=today or date.today(),
            sandbox_agents_md=sandbox_agents_md,
            instruction_config=instruction_config,
            instruction_inline_sources=tuple(inline_instructions),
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
        user_message_injections = tuple(
            part
            for part in (
                _build_memory_reminder(memory),
                _build_auto_search_reminder(auto_search_skills),
            )
            if part
        )
        return PromptBuildResult(
            system_prompt=assembly.system_prompt,
            user_message_injections=user_message_injections,
            assembly=assembly,
            assemble_context=context,
        )

    async def assemble(self, context: AssembleContext) -> AssembledPrompt:
        return await self._assembler.assemble(context)

    async def assemble_contexts(
        self,
        context: AssembleContext,
        *,
        system: AssembledPrompt,
    ) -> AssembledPrompt:
        return await self._assembler.assemble_contexts(context, system=system)

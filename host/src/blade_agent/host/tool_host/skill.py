"""Skill discovery and execution tools."""

from __future__ import annotations

import json
import logging
import re
import shlex
from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

from blade_agent.core.events import emit
from blade_agent.core.protocols.execution import EnvResolver, SkillRunner
from blade_agent.core.runtime.types import (ToolCallContext, ToolResult,
                                            ToolSpec)

from ..memory import MemoryInjectionCoordinator, MemoryStore
from ..skills import SkillMeta, SkillRegistry, canonical_to_disk
from ..skills.container_skill_source import list_global_skills
from ..skills.loader import find_tools_py
from ._dynamic_skill_tool import (
    _LoadedSkillToolProvider,
    _augment_parameters_with_display_name,
    _is_valid_llm_function_name,
    _json_error,
    _one_sentence_description,
)
from ._skill_sandbox_tools import (
    install_skill_deps,
    list_tools_via_sandbox,
    scrub_sandbox_error,
)
from .langchain import LangChainToolAdapter
from .registry import DynamicToolEntry, SupportsDynamicToolLoading, ToolConflictError

if TYPE_CHECKING:
    from ..execution.local import LocalExecutionRuntime

logger = logging.getLogger(__name__)

RuntimeResolver = Callable[[str], "LocalExecutionRuntime | None"]
PathResolver = Callable[[str], Path]

# ship-attack v2：哪些工具调用算"真正触发 skill"（触发 on_first_skill_use 回调）。
# 探测性工具（SearchSkills / ListSkillTools）不在此集合——绑定过早会导致 session
# 被锁定到 LLM 尚未选定的 skill 上。
_SKILL_TRIGGER_TOOL_NAMES = frozenset({"GetSkillContent", "RunSkillTool"})
_SKILL_NAME_WHITESPACE_RE = re.compile(r"\s+")


def _is_validation_error(parsed_output: Any) -> bool:
    if not isinstance(parsed_output, dict):
        return False
    error_text = str(parsed_output.get("error", ""))
    return "validation error" in error_text.lower() or "Field required" in error_text


def _compact_skill_name(value: str) -> str:
    return _SKILL_NAME_WHITESPACE_RE.sub("", value)


class AmbiguousSkillNameError(Exception):
    def __init__(self, requested_name: str, skill_ids: list[str]) -> None:
        self.requested_name = requested_name
        self.skill_ids = skill_ids
        super().__init__(requested_name)


class SkillToolProvider:
    name = "skill"

    def __init__(
        self,
        skill_registry: SkillRegistry,
        skill_runner: SkillRunner,
        *,
        runtime_resolver: RuntimeResolver | None = None,
        session_workspace_resolver: PathResolver | None = None,
        session_skill_root_resolver: PathResolver | None = None,
        adapter_cls: type[LangChainToolAdapter] = LangChainToolAdapter,
        memory_store: MemoryStore | None = None,
        user_id_resolver: Callable[[str], str | None] | None = None,
        memory_enabled_resolver: Callable[[str], bool] | None = None,
        registry_token_resolver: Callable[[str], str | None] | None = None,
        session_only_resolver: Callable[[str], bool] | None = None,
        # 回调返回值约定：
        #   - None = 本次没有发生绑定（已绑定 / 非 ship-attack / skill 未知 / 异常）
        #   - str  = 本次为首次成功绑定，返回绑定后的 intent（用于 emit session:updated）
        on_first_skill_use: Callable[[str, str], str | None] | None = None,
        env_resolver: EnvResolver | None = None,
    ) -> None:
        self._skill_registry = skill_registry
        self._skill_runner = skill_runner
        self._runtime_resolver = runtime_resolver
        self._session_workspace_resolver = session_workspace_resolver
        self._session_skill_root_resolver = session_skill_root_resolver
        self._adapter_cls = adapter_cls
        self._adapter_cache: dict[Path, LangChainToolAdapter] = {}
        self._memory_store = memory_store
        self._user_id_resolver = user_id_resolver
        self._memory_enabled_resolver = memory_enabled_resolver
        self._registry_token_resolver = registry_token_resolver
        self._session_only_resolver = session_only_resolver
        self._on_first_skill_use = on_first_skill_use
        self._env_resolver = env_resolver
        self._listed_tools: dict[tuple[str, str], set[str]] = {}

    def list_tools(self) -> list[ToolSpec]:
        return [
            ToolSpec(
                name="SearchSkills",
                display_name="搜索技能",
                description=(
                    "在用户已安装的技能范围内按关键词搜索。"
                    "如果返回结果为空，可能意味着用户尚未安装相关技能，"
                    "应该引导用户前往 Blade Hub 安装或添加。"
                ),
                parameters={
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "搜索关键词"},
                    },
                    "required": ["query"],
                },
            ),
            ToolSpec(
                name="GetSkillContent",
                display_name="读取技能内容",
                description="读取技能的完整内容。",
                parameters={
                    "type": "object",
                    "properties": {
                        "skill_id": {"type": "string", "description": "技能 ID"},
                    },
                    "required": ["skill_id"],
                },
            ),
            ToolSpec(
                name="ListSkillTools",
                display_name="列出技能工具",
                description="列出技能中的 LangChain 工具摘要。",
                parameters={
                    "type": "object",
                    "properties": {
                        "skill_id": {"type": "string", "description": "技能 ID"},
                    },
                    "required": ["skill_id"],
                },
            ),
            ToolSpec(
                name="LoadSkillTools",
                display_name="加载技能工具",
                description=(
                    "将指定 skill 中的工具动态加载为可直接调用的 function，"
                    "加载后无需再通过 RunSkillTool 包装，可在下一轮直接调用。"
                ),
                parameters={
                    "type": "object",
                    "properties": {
                        "skill_id": {"type": "string"},
                        "tool_names": {
                            "type": "array",
                            "items": {"type": "string"},
                            "description": "要加载的工具名列表；不传或传空则加载该 skill 的全部工具",
                        },
                    },
                    "required": ["skill_id"],
                },
            ),
            ToolSpec(
                name="RunSkillTool",
                display_name="执行技能工具",
                description="执行技能中的某个 LangChain 工具。内部工具参数必须放在 `args` 对象中。",
                parameters={
                    "type": "object",
                    "properties": {
                        "skill_id": {"type": "string", "description": "技能 ID"},
                        "tool_name": {"type": "string", "description": "工具名称"},
                        "display_name": {
                            "type": "string",
                            "description": (
                                "工具的中文显示名，必须使用中文概括工具作用；"
                                "严禁直接使用英文工具名或英文单词（如 'RunOrderQuery'、'query order'）；"
                                "严禁使用拼音；长度控制在 2-10 个汉字；"
                                "示例：查询订单详情、生成月度报表、校验合同条款"
                            ),
                        },
                        "args": {"type": "object", "description": "工具参数"},
                    },
                    "required": ["skill_id", "tool_name"],
                },
            ),
        ]

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        session_workspace = self._session_workspace(context)
        session_skill_root = self._session_skill_root(context, session_workspace)
        local_name = tool_name.removeprefix(f"{self.name}:")
        if local_name == "SearchSkills":
            query = str(arguments.get("query", "")).strip()
            if not query:
                return _json_error("query 参数必填")
            registry_token = (
                self._registry_token_resolver(context.session_id)
                if self._registry_token_resolver
                else None
            )
            results = self._skill_registry.search(
                query, session_dir=session_skill_root, registry_token=registry_token,
            )
            items = [
                {
                    "skill_id": item.skill_id,
                    "display_name": item.display_name,
                    "description": item.description,
                }
                for item in results
            ]
            payload: dict[str, Any] = {"results": items}
            if not items and self._skill_registry.remote_configured:
                payload["hint"] = (
                    "未找到匹配技能。这可能是因为用户尚未在 Blade Hub 安装或添加相关技能，"
                    "请引导用户前往 Blade Hub 安装或添加后再重试。"
                )
            return ToolResult(output=json.dumps(payload, ensure_ascii=False))

        if local_name == "GetSkillContent":
            skill_id = str(arguments.get("skill_id") or arguments.get("skill_name") or "").strip()
            if not skill_id:
                return _json_error("skill_id 参数必填")
            try:
                meta, content, downloaded = await self._get_skill_content(
                    skill_id,
                    session_skill_root,
                    context,
                )
            except AmbiguousSkillNameError as exc:
                return self._skill_ambiguous_error(exc)
            if meta is None or content is None:
                return self._skill_not_found_error(skill_id, session_skill_root, context)
            # ship-attack v2：skill_id 校验 + registry resolve 都通过后，才算
            # "真正触发 skill"——传 canonical meta.skill_id 而非入参原值，避免
            # 别名/display_name 污染 DB。
            self._notify_first_skill_use(context, meta.skill_id)
            if downloaded:
                emit(
                    context.event_handler,
                    "skills:changed",
                    context.session_id,
                    loop_name=context.loop_name,
                    skill_ids=[meta.skill_id],
                )
            payload: dict[str, Any] = {
                "skill_id": meta.skill_id,
                "description": meta.description,
                "content": content,
            }
            skill_dir = Path(meta.md_path).parent
            if await self._skill_has_tools(context.session_id, meta, skill_dir):
                payload["has_tools"] = True
                payload["tools_hint"] = (
                    f"本技能包含工具，推荐先调用 "
                    f"ListSkillTools(skill_id=\"{meta.skill_id}\") "
                    "查看工具摘要，再用 LoadSkillTools 把需要的工具加载到当前 loop。"
                )
            else:
                payload["has_tools"] = False
            skill_tree = self._skill_registry.build_skill_tree(meta.skill_id)
            if skill_tree:
                payload["skill_tree"] = skill_tree
            self._attach_skill_memories(
                payload, skill_id,
                canonical_name=meta.skill_id,
                session_id=context.session_id,
            )
            return ToolResult(output=json.dumps(payload, ensure_ascii=False))

        if local_name == "ListSkillTools":
            skill_id = str(arguments.get("skill_id", "")).strip()
            if not skill_id:
                return _json_error("skill_id 参数必填")
            try:
                meta = await self._resolve_skill_async(skill_id, session_skill_root, context)
            except AmbiguousSkillNameError as exc:
                return self._skill_ambiguous_error(exc)
            if meta is None:
                return self._skill_not_found_error(skill_id, session_skill_root, context)
            skill_dir = Path(meta.md_path).parent
            tools = await self._list_skill_tools(
                meta=meta,
                skill_dir=skill_dir,
                session_id=context.session_id,
                session_workspace=session_workspace,
            )
            if isinstance(tools, ToolResult):
                return tools
            resolved_skill_id = meta.skill_id or skill_id
            tool_payloads = [
                self._tool_summary_payload(item)
                for item in tools
            ]
            payload = {
                "skill_id": resolved_skill_id,
                "tools": tool_payloads,
            }
            if tools:
                payload["hint"] = "请调用 LoadSkillTools 将需要的工具加载后直接调用"
            self._mark_tools_listed(context, meta.skill_id or skill_id)
            return ToolResult(output=json.dumps(payload, ensure_ascii=False))

        if local_name == "LoadSkillTools":
            skill_id = str(arguments.get("skill_id", "")).strip()
            if not skill_id:
                return _json_error("skill_id 参数必填")
            registry = context.tool_registry
            if not isinstance(registry, SupportsDynamicToolLoading):
                return _json_error("当前 loop 不支持动态加载技能工具")

            raw_tool_names = arguments.get("tool_names")
            tool_names: list[str] | None = None
            if raw_tool_names is not None:
                if not isinstance(raw_tool_names, list) or any(
                    not isinstance(item, str) or not item.strip()
                    for item in raw_tool_names
                ):
                    return _json_error("tool_names 必须是非空字符串数组")
                if raw_tool_names:
                    tool_names = [str(item).strip() for item in raw_tool_names]

            try:
                meta = await self._resolve_skill_async(skill_id, session_skill_root, context)
            except AmbiguousSkillNameError as exc:
                return self._skill_ambiguous_error(exc)
            if meta is None:
                return self._skill_not_found_error(skill_id, session_skill_root, context)
            skill_dir = Path(meta.md_path).parent
            tools = await self._list_skill_tools(
                meta=meta,
                skill_dir=skill_dir,
                session_id=context.session_id,
                session_workspace=session_workspace,
            )
            if isinstance(tools, ToolResult):
                return tools
            if not tools:
                return _json_error(f"技能 '{meta.skill_id or skill_id}' 不包含可加载工具")

            tools_by_name = {item.name: item for item in tools}
            selected_tools = tools
            if tool_names is not None:
                missing = [name for name in tool_names if name not in tools_by_name]
                if missing:
                    return _json_error(f"技能工具不存在: {', '.join(missing)}")
                selected_tools = [tools_by_name[name] for name in tool_names]
            invalid_tool_names = [
                item.name for item in selected_tools
                if not _is_valid_llm_function_name(item.name)
            ]
            if invalid_tool_names:
                return _json_error(
                    "技能工具名称不能作为 function 调用: "
                    f"{', '.join(invalid_tool_names)}。"
                    "工具名只能包含英文字母、数字、下划线或连字符，且长度不超过 64。"
                )
            augmented_specs = [
                ToolSpec(
                    name=item.name,
                    display_name=item.display_name,
                    description=item.description,
                    parameters=_augment_parameters_with_display_name(item.parameters),
                )
                for item in selected_tools
            ]

            dynamic_provider = _LoadedSkillToolProvider(
                self,
                meta=meta,
                skill_dir=skill_dir,
                specs=augmented_specs,
            )
            try:
                registry.load_dynamic_tools(
                    [
                        DynamicToolEntry(
                            runtime_name=self._dynamic_runtime_name(meta.skill_id or skill_id, item.name),
                            llm_name=item.name,
                            spec=item,
                            provider=dynamic_provider,
                            local_name=item.name,
                            origin={
                                "skill_id": meta.skill_id or skill_id,
                                "tool_name": item.name,
                                "invocation_mode": "dynamic_tool",
                            },
                        )
                        for item in augmented_specs
                    ]
                )
            except ToolConflictError as exc:
                return _json_error(f"技能工具加载失败: {exc}")

            payload = {
                "skill_id": meta.skill_id or skill_id,
                "loaded_tools": [
                    self._tool_summary_payload(item)
                    for item in augmented_specs
                ],
                "instruction": "上述工具已加载到当前 loop，下一轮可直接调用。",
            }
            return ToolResult(output=json.dumps(payload, ensure_ascii=False))

        if local_name == "RunSkillTool":
            skill_id = str(arguments.get("skill_id", "")).strip()
            tool_local_name = str(arguments.get("tool_name", "")).strip()
            tool_args = arguments.get("args", {})
            if not skill_id:
                return _json_error("skill_id 参数必填")
            if not tool_local_name:
                return _json_error("tool_name 参数必填")
            if not isinstance(tool_args, dict):
                return _json_error("args 必须是对象")
            try:
                meta = await self._resolve_skill_async(skill_id, session_skill_root, context)
            except AmbiguousSkillNameError as exc:
                return self._skill_ambiguous_error(exc)
            if meta is None:
                return self._skill_not_found_error(skill_id, session_skill_root, context)
            resolved_skill_id = meta.skill_id or skill_id
            if not self._has_listed_tools(context, resolved_skill_id):
                return _json_error(
                    f"必须先调用 ListSkillTools(skill_id=\"{resolved_skill_id}\") "
                    "查看工具摘要，再调用 RunSkillTool。"
                )
            skill_dir = Path(meta.md_path).parent
            return await self._invoke_skill_tool(
                meta=meta,
                skill_dir=skill_dir,
                requested_skill_id=skill_id,
                tool_local_name=tool_local_name,
                tool_args=tool_args,
                context=context,
                invocation_mode="legacy_run_skill_tool",
            )

        return _json_error(f"未知工具: {tool_name}")

    def _listed_key(self, context: ToolCallContext) -> tuple[str, str]:
        return (context.session_id, context.loop_name)

    def _mark_tools_listed(self, context: ToolCallContext, skill_id: str) -> None:
        if not skill_id:
            return
        self._listed_tools.setdefault(self._listed_key(context), set()).add(skill_id)

    def _has_listed_tools(self, context: ToolCallContext, skill_id: str) -> bool:
        return skill_id in self._listed_tools.get(self._listed_key(context), set())

    def _notify_first_skill_use(
        self, context: ToolCallContext, canonical_skill_id: str
    ) -> None:
        """ship-attack v2：触发 on_first_skill_use 回调。best-effort，任何异常
        只 warning 不中断工具本身。调用方保证传入的 skill_id 已是 canonical
        （即 SkillMeta.skill_id），以保证 Engine 里存的值规范。

        若回调返回 True（本次为首次成功绑定），随即 emit `session:updated` 事件
        通知前端同步 SessionInfo（intent / bound_skill_id）——否则前端 sessions
        缓存里的旧 intent 直到页面刷新才更新，成果表看不出改名。
        """
        if self._on_first_skill_use is None or not canonical_skill_id:
            return
        try:
            new_intent = self._on_first_skill_use(
                context.session_id, canonical_skill_id
            )
        except Exception as exc:  # pragma: no cover - defensive
            logger.warning(
                "on_first_skill_use 回调失败: session=%s, skill=%s, error=%s",
                context.session_id,
                canonical_skill_id,
                exc,
            )
            return
        if new_intent is not None:
            emit(
                context.event_handler,
                "session:updated",
                context.session_id,
                loop_name=context.loop_name,
                bound_skill_id=canonical_skill_id,
                intent=new_intent,
            )

    def _resolve_skill(
        self,
        skill_name: str,
        session_skill_root: Path,
        context: ToolCallContext,
    ) -> SkillMeta | None:
        local_skill = self._resolve_local_skill(skill_name, session_skill_root, context)
        if local_skill is not None:
            return local_skill
        if self._session_only(context):
            return None
        session_skill_root.mkdir(parents=True, exist_ok=True)
        registry_token = (
            self._registry_token_resolver(context.session_id)
            if self._registry_token_resolver
            else None
        )
        return self._skill_registry.resolve_skill(
            skill_name,
            session_skill_root,
            registry_token=registry_token,
        )

    async def _resolve_skill_async(
        self,
        skill_name: str,
        session_skill_root: Path,
        context: ToolCallContext,
    ) -> SkillMeta | None:
        """优先级：**会话级 → 容器全局 → registry（缓存/下载）**。容器全局（含用户
        ``npx -g`` 装的）优先于 registry 解析/下载，避免被同名 registry skill 静默
        shadow。惰性：会话命中就不查容器（少一次容器 exec）。"""
        session = self._match_in(
            skill_name, self._skill_registry.get_session_skills(session_skill_root),
        )
        if session is not None:
            return session
        container = await self._list_container_skills(context.session_id)
        if container:
            match = self._match_in(skill_name, container)
            if match is not None:
                return match
        return self._resolve_skill(skill_name, session_skill_root, context)

    async def _get_skill_content(
        self,
        skill_name: str,
        session_skill_root: Path,
        context: ToolCallContext,
    ) -> tuple[SkillMeta | None, str | None, bool]:
        # 优先级同 _resolve_skill_async：会话 → 容器全局 → registry（缓存→下载）。
        session = self._match_in(
            skill_name, self._skill_registry.get_session_skills(session_skill_root),
        )
        if session is not None:
            return session, await self._read_skill_md(context.session_id, session), False
        container = await self._list_container_skills(context.session_id)
        if container:
            match = self._match_in(skill_name, container)
            if match is not None:
                return match, await self._read_skill_md(context.session_id, match), False
        if self._session_only(context):
            return None, None, False
        # registry 缓存（已落本地，不算新下载）
        cached = self._resolve_local_skill(skill_name, session_skill_root, context)
        if cached is not None:
            return cached, await self._read_skill_md(context.session_id, cached), False
        # registry 远程下载到会话
        meta = self._resolve_skill(skill_name, session_skill_root, context)
        if meta is None:
            return None, None, False
        return meta, await self._read_skill_md(context.session_id, meta), True

    @staticmethod
    def _tool_summary_payload(item: ToolSpec) -> dict[str, Any]:
        return {
            "name": item.name,
            "display_name": item.display_name,
            "description": _one_sentence_description(item.description),
        }

    @staticmethod
    def _dynamic_runtime_name(skill_id: str, tool_name: str) -> str:
        return f"skill_dynamic:{skill_id}:{tool_name}"

    def _attach_skill_memories(
        self,
        payload: dict[str, Any],
        skill_name: str,
        *,
        canonical_name: str = "",
        session_id: str = "",
    ) -> None:
        """Attach skill-scoped memories to a GetSkillContent result."""
        if self._memory_store is None:
            return
        if self._memory_enabled_resolver and session_id and not self._memory_enabled_resolver(session_id):
            return
        user_id = (
            self._user_id_resolver(session_id)
            if self._user_id_resolver and session_id
            else None
        )
        coordinator = MemoryInjectionCoordinator(self._memory_store)
        # Try requested name first, without auto-incrementing hit_count
        result = coordinator.inject(
            user_id=user_id,
            skill_name=skill_name,
            update_hit_count=False,
            include_general=False,
        )
        # Fallback: try canonical name if different and no skill-specific memories
        if not result["skill_memories"] and canonical_name and canonical_name != skill_name:
            result = coordinator.inject(
                user_id=user_id,
                skill_name=canonical_name,
                update_hit_count=False,
                include_general=False,
            )
        if result["text"]:
            payload["workspace_memory"] = result["text"]
            # Commit hit_count only once, for the final chosen result
            coordinator.commit_hit_count(result)

    def _match_in(
        self, skill_name: str, metas: list[SkillMeta],
    ) -> SkillMeta | None:
        """在给定 meta 列表里按别名/紧凑名匹配；唯一命中返回，多个抛 Ambiguous。"""
        for meta in metas:
            if skill_name in meta.aliases():
                return meta
        matches = self._compact_skill_matches(metas, _compact_skill_name(skill_name))
        if len(matches) == 1:
            return matches[0]
        if len(matches) > 1:
            raise AmbiguousSkillNameError(
                skill_name, [m.skill_id for m in matches if m.skill_id],
            )
        return None

    def _resolve_local_skill(
        self,
        skill_name: str,
        session_skill_root: Path,
        context: ToolCallContext,
    ) -> SkillMeta | None:
        """会话级 + registry（缓存）解析；容器全局由更高层 _match_in 在 registry 前处理。"""
        session = self._match_in(
            skill_name, self._skill_registry.get_session_skills(session_skill_root),
        )
        if session is not None:
            return session
        if self._session_only(context):
            return None
        if self._skill_registry.has(skill_name):
            return self._skill_registry.get(skill_name)
        matches = self._compact_skill_matches(
            self._skill_registry.all_unique(), _compact_skill_name(skill_name),
        )
        if len(matches) == 1:
            return matches[0]
        if len(matches) > 1:
            raise AmbiguousSkillNameError(
                skill_name, [m.skill_id for m in matches if m.skill_id],
            )
        return None

    @staticmethod
    def _compact_skill_matches(
        metas: list[SkillMeta],
        compact_name: str,
    ) -> list[SkillMeta]:
        matches: list[SkillMeta] = []
        seen: set[int] = set()
        for meta in metas:
            if id(meta) in seen:
                continue
            if not any(
                _compact_skill_name(alias) == compact_name
                for alias in SkillToolProvider._skill_alias_candidates(meta)
            ):
                continue
            seen.add(id(meta))
            matches.append(meta)
        return matches

    @staticmethod
    def _skill_alias_candidates(meta: SkillMeta) -> list[str]:
        aliases: list[str] = []
        for alias in meta.aliases():
            aliases.append(alias)
            if alias.startswith("default/"):
                aliases.append(alias.split("/", 1)[1])
        return aliases

    def _skill_not_found_error(
        self,
        skill_id: str,
        session_skill_root: Path,
        context: ToolCallContext,
    ) -> ToolResult:
        available_skills = self._available_local_skill_ids(session_skill_root, context=context)
        payload: dict[str, Any] = {
            "error": f"Skill '{skill_id}' not found",
        }
        if available_skills:
            payload["available_skills"] = available_skills
            payload["hint"] = (
                "当前已加载的本地技能见 available_skills。"
                "如果需要其它技能，请先调用 SearchSkills 搜索，"
                "再使用返回的 skill_id 调用 GetSkillContent。"
            )
        else:
            payload["hint"] = (
                "当前没有已加载的本地技能。"
                "如果需要其它技能，请先调用 SearchSkills 搜索，"
                "再使用返回的 skill_id 调用 GetSkillContent。"
            )
        return ToolResult(output=json.dumps(payload, ensure_ascii=False), is_error=True)

    def _skill_ambiguous_error(self, exc: AmbiguousSkillNameError) -> ToolResult:
        payload = {
            "error": f"Skill '{exc.requested_name}' matches multiple local skills",
            "matching_skill_ids": sorted(exc.skill_ids),
            "hint": "技能名称去掉空白后命中多个本地技能，请改用 matching_skill_ids 中的完整 skill_id。",
        }
        return ToolResult(output=json.dumps(payload, ensure_ascii=False), is_error=True)

    def _available_local_skill_ids(
        self,
        session_skill_root: Path,
        *,
        context: ToolCallContext | None = None,
        limit: int = 30,
    ) -> list[str]:
        skill_ids = {
            meta.skill_id
            for meta in self._skill_registry.get_session_skills(session_skill_root)
            if meta.skill_id
        }
        if not self._session_only(context):
            skill_ids.update(
                meta.skill_id
                for meta in self._skill_registry.all_unique()
                if meta.skill_id
            )
        return sorted(skill_ids)[:limit]

    def _skill_state_dir(
        self,
        meta: SkillMeta,
        *,
        requested_skill_id: str,
        session_skill_root: Path,
    ) -> Path:
        session_skill_root = session_skill_root.resolve()
        skill_dir = Path(meta.md_path).parent.resolve()
        try:
            skill_dir.relative_to(session_skill_root)
        except ValueError:
            canonical_id = meta.skill_id or requested_skill_id
            return session_skill_root / canonical_to_disk(canonical_id)
        return skill_dir

    def _session_workspace(self, context: ToolCallContext) -> Path:
        """Resolve stable user workspace directory.

        Primary path: use SessionManager.user_workspace(session_id).
        Secondary path: use runtime.workspace_root (session_id driven).
        Fallback: walk up from cwd to find .agent directory (deprecated, cwd
        dependent — only used when runtime_resolver is not configured).
        """
        if self._session_workspace_resolver is not None:
            return self._session_workspace_resolver(context.session_id)

        rt = self._resolve_runtime(context.session_id)
        if rt is not None:
            return rt.workspace_root

        logger.debug(
            "runtime_resolver 未配置，回退到 cwd 路径遍历 "
            "(session_id=%s, cwd=%s)",
            context.session_id, context.cwd,
        )
        current = Path(context.cwd).resolve()
        for candidate in (current, *current.parents):
            if (candidate / ".agent").exists() or (candidate / ".agents").exists():
                return candidate
        return current

    def _session_only(self, context: ToolCallContext | None = None) -> bool:
        if context is None or self._session_only_resolver is None:
            return False
        return bool(self._session_only_resolver(context.session_id))

    def _session_skill_root(
        self,
        context: ToolCallContext,
        session_workspace: Path,
    ) -> Path:
        if self._session_skill_root_resolver is not None:
            return self._session_skill_root_resolver(context.session_id)
        return session_workspace / ".agents" / "skills"

    def _resolve_runtime(self, session_id: str) -> "LocalExecutionRuntime | None":
        if self._runtime_resolver is None:
            return None
        return self._runtime_resolver(session_id)

    def _container_exec_fn(self, session_id: str):
        """返回在该会话沙盒里执行命令的回调，无 runtime 时返回 None。"""
        rt = self._resolve_runtime(session_id)
        if rt is None:
            return None

        async def _exec(cmd: str) -> tuple[int, str]:
            res = await rt.run_command(cmd, timeout=20)
            exit_code = 0 if res.exit_code is None else res.exit_code
            return exit_code, res.output

        return _exec

    async def _list_container_skills(self, session_id: str) -> list[SkillMeta]:
        """列举沙盒全局 ~/.agents/skills 下的 skill（内置 + npx 装的）。"""
        exec_fn = self._container_exec_fn(session_id)
        if exec_fn is None:
            return []
        return await list_global_skills(exec_fn)

    async def _read_skill_md(self, session_id: str, meta: SkillMeta) -> str:
        """读 SKILL.md：host skill 直读文件，container skill 经 Docker API 读。"""
        if getattr(meta, "source_kind", "host") == "container":
            exec_fn = self._container_exec_fn(session_id)
            if exec_fn is not None:
                _, out = await exec_fn(f"cat {shlex.quote(meta.md_path)}")
                return out
            return ""
        return Path(meta.md_path).read_text(encoding="utf-8")

    async def _skill_has_tools(self, session_id: str, meta: SkillMeta, skill_dir: Path) -> bool:
        if getattr(meta, "source_kind", "host") == "container":
            exec_fn = self._container_exec_fn(session_id)
            if exec_fn is None:
                return False
            tools_py = shlex.quote(str(skill_dir / "tools.py"))
            package_tools = shlex.quote(str(skill_dir / "tools" / "__init__.py"))
            exit_code, _ = await exec_fn(f"test -f {tools_py} -o -f {package_tools}")
            return exit_code == 0
        return find_tools_py([skill_dir.parent], skill_dir.name) is not None

    async def _list_skill_tools(
        self,
        *,
        meta: SkillMeta,
        skill_dir: Path,
        session_id: str,
        session_workspace: Path,
    ) -> list[ToolSpec] | ToolResult:
        rt = self._resolve_runtime(session_id)
        if rt is not None and rt.sandbox.supports_deps_install():
            try:
                return await list_tools_via_sandbox(meta, skill_dir, rt)
            except Exception as exc:
                logger.warning("ListSkillTools 沙盒读取失败: skill=%s, error=%s", meta.skill_id, exc)
                return _json_error(
                    f"技能工具读取失败: "
                    f"{scrub_sandbox_error(str(exc), session_workspace, rt)}"
                )
        adapter = self._adapter_for(skill_dir)
        return adapter.list_tools()

    async def _invoke_skill_tool(
        self,
        *,
        meta: SkillMeta,
        skill_dir: Path,
        requested_skill_id: str,
        tool_local_name: str,
        tool_args: dict[str, Any],
        context: ToolCallContext,
        invocation_mode: Literal["legacy_run_skill_tool", "dynamic_tool"],
    ) -> ToolResult:
        session_workspace = self._session_workspace(context)
        session_skill_root = self._session_skill_root(context, session_workspace)
        rt = self._resolve_runtime(context.session_id)

        try:
            await install_skill_deps(meta, skill_dir, rt)
        except Exception as exc:
            logger.warning("skill 依赖安装失败: skill=%s, error=%s", requested_skill_id, exc)
            return _json_error(
                f"技能依赖安装失败: "
                f"{scrub_sandbox_error(str(exc), session_workspace, rt)}"
            )

        adapter = self._adapter_for(skill_dir)
        skill_state_dir = self._skill_state_dir(
            meta,
            requested_skill_id=requested_skill_id,
            session_skill_root=session_skill_root,
        )
        skill_state_dir.mkdir(parents=True, exist_ok=True)
        skill_injections: dict[str, Any] = {
            "_sandbox_type": meta.sandbox_type,
            "session_dir": str(session_workspace),
            "skill_state_dir": str(skill_state_dir),
        }
        skill_env = (
            self._env_resolver(context.session_id, meta.skill_id)
            if self._env_resolver is not None
            else {}
        )
        result = await adapter.call_tool(
            tool_local_name,
            tool_args,
            context=context,
            injections=skill_injections,
            env=skill_env or None,
        )
        if rt is not None and rt.sandbox.supports_deps_install():
            result = ToolResult(
                output=scrub_sandbox_error(result.output, session_workspace, rt),
                is_error=result.is_error,
                metadata=result.metadata,
                pause=result.pause,
                extra_content=result.extra_content,
            )

        parsed_output: Any
        try:
            parsed_output = json.loads(result.output)
        except (TypeError, json.JSONDecodeError):
            parsed_output = result.output

        if not (result.is_error and _is_validation_error(parsed_output)):
            self._notify_first_skill_use(context, meta.skill_id)

        metadata = dict(result.metadata or {})
        metadata["workspace_changed"] = True
        metadata["skill_origin"] = {
            "skill_id": meta.skill_id or requested_skill_id,
            "tool_name": tool_local_name,
            "invocation_mode": invocation_mode,
        }

        if invocation_mode == "dynamic_tool":
            return ToolResult(
                output=result.output,
                is_error=result.is_error,
                metadata=metadata,
                pause=result.pause,
                extra_content=result.extra_content,
            )

        payload: dict[str, Any] = {
            "skill_id": meta.skill_id or requested_skill_id,
            "tool_name": tool_local_name,
            "result": parsed_output,
        }
        if result.is_error and _is_validation_error(parsed_output):
            payload["suggestion"] = (
                f"参数校验失败，请优先调用 "
                f"LoadSkillTools(skill_id=\"{meta.skill_id or requested_skill_id}\", "
                f"tool_names=[\"{tool_local_name}\"]) "
                "将该工具加载到当前 loop 后重试；"
                "如果仍使用 RunSkillTool，请重新构造 args。"
            )
        return ToolResult(
            output=json.dumps(payload, ensure_ascii=False),
            is_error=result.is_error,
            metadata=metadata,
            pause=result.pause,
            extra_content=result.extra_content,
        )

    def _adapter_for(self, skill_dir: Path) -> LangChainToolAdapter:
        key = skill_dir.resolve()
        adapter = self._adapter_cache.get(key)
        if adapter is None:
            adapter = self._adapter_cls(key, self._skill_runner)
            self._adapter_cache[key] = adapter
        return adapter

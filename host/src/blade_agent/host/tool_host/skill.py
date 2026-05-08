"""Skill discovery and execution tools."""

from __future__ import annotations

import hashlib
import json
import logging
import shlex
import shutil
import uuid
from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any

from blade_agent.core.events import emit
from blade_agent.core.protocols.execution import SkillRunner
from blade_agent.core.runtime.types import (ToolCallContext, ToolResult,
                                            ToolSpec)

from ..memory import MemoryInjectionCoordinator, MemoryStore
from ..skills import SkillMeta, SkillRegistry, canonical_to_disk
from .file_ops import scrub_host_path
from .langchain import LangChainToolAdapter

if TYPE_CHECKING:
    from ..execution.local import LocalExecutionRuntime

logger = logging.getLogger(__name__)

RuntimeResolver = Callable[[str], "LocalExecutionRuntime | None"]
PathResolver = Callable[[str], Path]

# ship-attack v2：哪些工具调用算"真正触发 skill"（触发 on_first_skill_use 回调）。
# 探测性工具（SearchSkills / ListSkillTools）不在此集合——绑定过早会导致 session
# 被锁定到 LLM 尚未选定的 skill 上。
_SKILL_TRIGGER_TOOL_NAMES = frozenset({"GetSkillContent", "RunSkillTool"})


def _json_error(message: str) -> ToolResult:
    return ToolResult(output=json.dumps({"error": message}, ensure_ascii=False), is_error=True)


def _is_validation_error(parsed_output: Any) -> bool:
    if not isinstance(parsed_output, dict):
        return False
    error_text = str(parsed_output.get("error", ""))
    return "validation error" in error_text.lower() or "Field required" in error_text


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
        registry_token_resolver: Callable[[str], str | None] | None = None,
        session_only_resolver: Callable[[str], bool] | None = None,
        # 回调返回值约定：
        #   - None = 本次没有发生绑定（已绑定 / 非 ship-attack / skill 未知 / 异常）
        #   - str  = 本次为首次成功绑定，返回绑定后的 intent（用于 emit session:updated）
        on_first_skill_use: Callable[[str, str], str | None] | None = None,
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
        self._registry_token_resolver = registry_token_resolver
        self._session_only_resolver = session_only_resolver
        self._on_first_skill_use = on_first_skill_use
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
                description="列出技能中的 LangChain 工具及参数 Schema。",
                parameters={
                    "type": "object",
                    "properties": {
                        "skill_id": {"type": "string", "description": "技能 ID"},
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
            meta, content, downloaded = self._get_skill_content(
                skill_id,
                session_skill_root,
                context,
            )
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
            if (skill_dir / "tools.py").exists():
                payload["has_tools"] = True
                payload["tools_hint"] = (
                    f"本技能包含工具，使用前必须先调用 "
                    f"ListSkillTools(skill_id=\"{meta.skill_id}\") "
                    f"获取工具列表与参数 Schema，再用 RunSkillTool 调用。"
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
            meta = self._resolve_skill(skill_id, session_skill_root, context)
            if meta is None:
                return self._skill_not_found_error(skill_id, session_skill_root, context)
            skill_dir = Path(meta.md_path).parent

            rt = self._resolve_runtime(context.session_id)
            if rt is not None and rt.sandbox.supports_deps_install():
                try:
                    tools = await self._list_tools_via_sandbox(meta, skill_dir, rt)
                except Exception as exc:
                    logger.warning("ListSkillTools 沙盒读取失败: skill=%s, error=%s", skill_id, exc)
                    return _json_error(
                        f"技能工具读取失败: "
                        f"{self._scrub_sandbox_error(str(exc), session_workspace, rt)}"
                    )
            else:
                adapter = self._adapter_for(skill_dir)
                tools = adapter.list_tools()
            resolved_skill_id = meta.skill_id or skill_id
            tool_payloads = [
                {
                    "name": item.name,
                    "display_name": item.display_name,
                    "description": item.description,
                    "args_schema": item.parameters,
                }
                for item in tools
            ]
            payload = {
                "skill_id": resolved_skill_id,
                "tools": tool_payloads,
            }
            if tools:
                payload["instruction"] = (
                    f"本技能共有 {len(tools)} 个工具，请按需逐个调用。"
                    "调用 RunSkillTool 时使用 skill_id、tool_name、display_name 和 args；"
                    "内部工具参数放在 args 对象中。"
                )
            self._mark_tools_listed(context, meta.skill_id or skill_id)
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
            meta = self._resolve_skill(skill_id, session_skill_root, context)
            if meta is None:
                return self._skill_not_found_error(skill_id, session_skill_root, context)
            resolved_skill_id = meta.skill_id or skill_id
            if not self._has_listed_tools(context, resolved_skill_id):
                return _json_error(
                    f"必须先调用 ListSkillTools(skill_id=\"{resolved_skill_id}\") "
                    f"获取工具的参数 Schema，再调用 RunSkillTool。"
                )
            # ship-attack v2：全部参数校验通过、skill resolve 成功后才触发绑定。
            # 这样 LLM 发送的"参数不完整的坏调用"不会把 session 锁死到还没真正
            # 跑起来的 skill；传规范 meta.skill_id 保证 DB 里的值统一。
            self._notify_first_skill_use(context, meta.skill_id)
            skill_dir = Path(meta.md_path).parent

            # 依赖安装（Docker 模式下）
            rt = self._resolve_runtime(context.session_id)
            try:
                await self._install_skill_deps(meta, skill_dir, rt)
            except Exception as exc:
                logger.warning("skill 依赖安装失败: skill=%s, error=%s", skill_id, exc)
                return _json_error(
                    f"技能依赖安装失败: "
                    f"{self._scrub_sandbox_error(str(exc), session_workspace, rt)}"
                )

            adapter = self._adapter_for(skill_dir)
            skill_state_dir = self._skill_state_dir(
                meta,
                requested_skill_id=skill_id,
                session_skill_root=session_skill_root,
            )
            skill_state_dir.mkdir(parents=True, exist_ok=True)
            # 通过 injections 透传 sandbox_type
            skill_injections: dict[str, Any] = {
                "_sandbox_type": meta.sandbox_type,
                "session_dir": str(session_workspace),
                "skill_state_dir": str(skill_state_dir),
            }
            result = await adapter.call_tool(
                tool_local_name, tool_args,
                context=context,
                injections=skill_injections,
            )
            if rt is not None and rt.sandbox.supports_deps_install():
                result = ToolResult(
                    output=self._scrub_sandbox_error(result.output, session_workspace, rt),
                    is_error=result.is_error,
                    metadata=result.metadata,
                )
            parsed_output: Any
            try:
                parsed_output = json.loads(result.output)
            except (TypeError, json.JSONDecodeError):
                parsed_output = result.output
            payload: dict[str, Any] = {
                "skill_id": meta.skill_id or skill_id,
                "tool_name": tool_local_name,
                "result": parsed_output,
            }
            if result.is_error and _is_validation_error(parsed_output):
                payload["suggestion"] = (
                    f"参数校验失败，请先调用 ListSkillTools(skill_id=\"{meta.skill_id or skill_id}\") "
                    f"获取 {tool_local_name} 的完整参数 Schema，然后按 Schema 重新构造参数。"
                )
            metadata = dict(result.metadata or {})
            metadata["workspace_changed"] = True
            return ToolResult(
                output=json.dumps(payload, ensure_ascii=False),
                is_error=result.is_error,
                metadata=metadata,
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
        session_skill = self._find_session_skill(skill_name, session_skill_root)
        if session_skill is not None:
            return session_skill
        if self._session_only(context):
            return None
        if self._skill_registry.has(skill_name):
            return self._skill_registry.get(skill_name)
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

    def _get_skill_content(
        self,
        skill_name: str,
        session_skill_root: Path,
        context: ToolCallContext,
    ) -> tuple[SkillMeta | None, str | None, bool]:
        session_skill = self._find_session_skill(skill_name, session_skill_root)
        if session_skill is not None:
            return session_skill, Path(session_skill.md_path).read_text(encoding="utf-8"), False
        if self._session_only(context):
            return None, None, False
        if self._skill_registry.has(skill_name):
            meta = self._skill_registry.get(skill_name)
            return meta, self._skill_registry.get_content(skill_name), False
        meta = self._resolve_skill(skill_name, session_skill_root, context)
        if meta is None:
            return None, None, False
        return meta, Path(meta.md_path).read_text(encoding="utf-8"), True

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
        user_id = (
            self._user_id_resolver(session_id)
            if self._user_id_resolver and session_id
            else None
        )
        coordinator = MemoryInjectionCoordinator(self._memory_store)
        # Try requested name first, without auto-incrementing hit_count
        result = coordinator.inject(
            user_id=user_id, skill_name=skill_name, update_hit_count=False,
        )
        # Fallback: try canonical name if different and no skill-specific memories
        if not result["skill_memories"] and canonical_name and canonical_name != skill_name:
            result = coordinator.inject(
                user_id=user_id, skill_name=canonical_name, update_hit_count=False,
            )
        if result["text"]:
            payload["workspace_memory"] = result["text"]
            # Commit hit_count only once, for the final chosen result
            coordinator.commit_hit_count(result)

    def _find_session_skill(self, skill_name: str, session_skill_root: Path) -> SkillMeta | None:
        for meta in self._skill_registry.get_session_skills(session_skill_root):
            if skill_name in meta.aliases():
                return meta
        return None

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
            if (candidate / ".agent").exists():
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
        return session_workspace / ".agent" / "skills"

    def _resolve_runtime(self, session_id: str) -> "LocalExecutionRuntime | None":
        if self._runtime_resolver is None:
            return None
        return self._runtime_resolver(session_id)

    @staticmethod
    def _scrub_sandbox_error(
        message: str,
        session_workspace: Path,
        rt: "LocalExecutionRuntime | None",
    ) -> str:
        if rt is None or not rt.sandbox.supports_deps_install():
            return message
        return scrub_host_path(message, str(session_workspace), True)

    @staticmethod
    def _deps_cache_key(
        source_root: str,
        skill_dir: Path,
        requirements_path: Path,
        pyproject_path: Path,
    ) -> str:
        """Generate a cache key that includes dependency manifest content hash.

        When requirements.txt or pyproject.toml is edited, the hash changes
        and install_requirements() re-runs without needing a container restart.
        """
        h = hashlib.md5()
        h.update(f"{source_root}:{skill_dir.resolve()}".encode())
        for dep_file in (requirements_path, pyproject_path):
            if dep_file.exists():
                h.update(dep_file.read_bytes())
        return f"{source_root}:{skill_dir.name}:{h.hexdigest()[:12]}"

    async def _install_skill_deps(
        self,
        meta: SkillMeta,
        skill_dir: Path,
        rt: "LocalExecutionRuntime | None",
    ) -> None:
        """Docker 模式下，在 skill 执行前安装依赖。"""
        if rt is None:
            return
        sandbox = rt.sandbox
        if not sandbox.supports_deps_install():
            return

        source_root, container_skill_dir = rt.container_skill_location(skill_dir)

        # 检查依赖声明文件
        requirements_path = skill_dir / "requirements.txt"
        pyproject_path = skill_dir / "pyproject.toml"

        # cache_key 包含依赖文件内容摘要，编辑后自动失效
        cache_key = self._deps_cache_key(source_root, skill_dir, requirements_path, pyproject_path)

        kwargs: dict[str, Any] = {
            "cache_key": cache_key,
            "sandbox_type": meta.sandbox_type,
        }
        if requirements_path.exists():
            kwargs["requirements_path"] = f"{container_skill_dir}/requirements.txt"
        if pyproject_path.exists():
            kwargs["pyproject_path"] = f"{container_skill_dir}/pyproject.toml"

        # 无依赖声明则跳过
        if "requirements_path" not in kwargs and "pyproject_path" not in kwargs:
            return

        logger.debug(
            "安装 skill 依赖: skill=%s, sandbox_type=%s, cache_key=%s",
            meta.skill_id, meta.sandbox_type, cache_key,
        )
        await sandbox.install_requirements(**kwargs)

    async def _list_tools_via_sandbox(
        self,
        meta: SkillMeta,
        skill_dir: Path,
        rt: "LocalExecutionRuntime | None",
    ) -> list[ToolSpec]:
        """Docker 模式下通过 runner describe action 在容器内获取 tool schemas。

        调用方应仅在 Docker 模式下调用；失败时抛出异常，由上层转换为结构化错误。
        """
        if rt is None or not rt.sandbox.supports_deps_install():
            raise RuntimeError("当前运行环境不支持沙盒读取工具定义")

        sandbox = rt.sandbox

        workspace_root = rt.workspace_root
        container_session_dir = sandbox.container_session_dir
        _, container_skill_dir = rt.container_skill_location(skill_dir)
        container_tool_path = rt.container_tool_path(skill_dir)

        try:
            await self._install_skill_deps(meta, skill_dir, rt)
        except Exception as exc:
            raise RuntimeError(f"技能依赖安装失败: {exc}") from exc

        # 复制 runner 到 workspace
        runner_dir = workspace_root / ".agent" / "runner"
        runner_dir.mkdir(parents=True, exist_ok=True)
        host_runner = Path(__file__).parent.parent / "execution" / "langchain_runner.py"
        dest_runner = runner_dir / "langchain_runner.py"
        shutil.copy2(host_runner, dest_runner)

        # 写 describe request
        safe_name = skill_dir.name.replace(" ", "_")
        request_name = f"{safe_name}-describe-{uuid.uuid4().hex[:8]}.json"
        request_path = runner_dir / request_name
        request_path.write_text(
            json.dumps({
                "action": "describe",
                "tool_path": container_tool_path,
                "tool_name": "",
                "arguments": {},
                "injections": {},
            }, ensure_ascii=False),
            encoding="utf-8",
        )
        result_path = Path(f"{request_path}.result.json")

        container_runner = f"{container_session_dir}/.agent/runner/langchain_runner.py"
        container_request = f"{container_session_dir}/.agent/runner/{request_name}"

        try:
            exec_result = await sandbox.execute(
                f"python3 {shlex.quote(container_runner)} {shlex.quote(container_request)}",
                cwd=".",
                timeout=60,
                sandbox_type=meta.sandbox_type,
            )
            if not result_path.exists():
                detail = exec_result.output.strip()
                if detail:
                    raise RuntimeError(f"沙盒未生成工具定义结果: {detail}")
                raise RuntimeError("沙盒未生成工具定义结果")
            payload = json.loads(result_path.read_text(encoding="utf-8"))
            if exec_result.exit_code != 0:
                raise RuntimeError(payload.get("error") or exec_result.output or "沙盒执行失败")
            if payload.get("status") != "ok":
                raise RuntimeError(payload.get("error") or "沙盒读取工具定义失败")
            return [
                ToolSpec(
                    name=t["name"],
                    display_name=t.get("display_name") or t["name"],
                    description=t.get("description", ""),
                    parameters=t.get("args_schema", {}),
                )
                for t in payload.get("tools", [])
            ]
        except RuntimeError:
            raise
        except Exception as exc:
            raise RuntimeError(f"沙盒执行失败: {exc}") from exc
        finally:
            for p in (request_path, result_path):
                try:
                    p.unlink()
                except FileNotFoundError:
                    pass

    def _adapter_for(self, skill_dir: Path) -> LangChainToolAdapter:
        key = skill_dir.resolve()
        adapter = self._adapter_cache.get(key)
        if adapter is None:
            adapter = self._adapter_cls(key, self._skill_runner)
            self._adapter_cache[key] = adapter
        return adapter

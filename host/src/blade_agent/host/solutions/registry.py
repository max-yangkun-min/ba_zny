"""Registry for built-in Blade Agent solutions."""

from __future__ import annotations

import importlib.resources as resources
from collections.abc import Sequence
import logging
from pathlib import Path
from typing import Any

from .constants import REQUIRED_BUILTIN_SOLUTION_IDS
from .manifest import SolutionLoadError, load_manifest, load_role_manifest
from .model import BizRole, Solution
from .prompt_renderer import compile_template
from .skill_sync import _iter_skill_dirs, resolve_local_skill_dir

logger = logging.getLogger(__name__)


class SolutionNotFound(KeyError):
    """Raised when a solution id is not registered."""


class SolutionCollisionError(ValueError):
    """Raised when ``register(replace=False)`` would overwrite an existing id.

    Lets callers (e.g. test-session loaders) detect that a draft would
    clobber a builtin or another session's solution in the process-wide
    registry and fall back to a session-scoped lookup path.
    """


class SolutionRegistry:
    def __init__(self) -> None:
        self._solutions: dict[str, Solution] = {}
        self._invalid_solutions: dict[str, str] = {}
        # 同时留下原始异常:调用方需要区分"方案包写错了"和"加载时机器出问题了",
        # 光看 str(exc) 分不出来。
        self._invalid_errors: dict[str, Exception] = {}

    @classmethod
    def scan_builtin(
        cls,
        *,
        skill_registry: Any | None = None,
        extra_roots: Sequence[Path] = (),
    ) -> SolutionRegistry:
        """扫描内置与扩展 Solution，并保护平台必备的内置实现。"""
        registry = cls()
        builtin_root = resources.files(__package__).joinpath("builtin")
        with resources.as_file(builtin_root) as root:
            registry.scan(root, skill_registry=skill_registry)
        required_builtins: dict[str, Solution] = {}
        for solution_id in REQUIRED_BUILTIN_SOLUTION_IDS:
            try:
                required_builtins[solution_id] = registry.get(solution_id)
            except SolutionNotFound as exc:
                reason = registry.list_invalid().get(solution_id)
                suffix = f": {reason}" if reason else ""
                raise SolutionLoadError(
                    f"required builtin solution {solution_id!r} failed to load{suffix}"
                ) from exc
        for extra in extra_roots:
            extra = Path(extra)
            if extra.is_dir():
                registry.scan(extra, skill_registry=skill_registry, lenient=True)
        for solution in required_builtins.values():
            registry.register(solution, replace=True)
        return registry

    def scan(
        self,
        root: Path,
        *,
        skill_registry: Any | None = None,
        lenient: bool = False,
    ) -> None:
        for solution_dir in sorted(root.iterdir(), key=lambda item: item.name):
            if not solution_dir.is_dir() or solution_dir.name.startswith("."):
                continue
            if solution_dir.name.endswith(".blade-build"):
                continue
            if solution_dir.name == "default" and not (solution_dir / "solution.yaml").exists():
                continue
            try:
                solution = self._load_solution(solution_dir, skill_registry=skill_registry)
            except Exception as exc:
                if not lenient:
                    self._record_invalid(solution_dir.name, exc)
                    continue
                try:
                    from .user_solution import load_user_solution_lenient
                    solution = load_user_solution_lenient(solution_dir)
                except Exception as lenient_exc:
                    self._record_invalid(solution_dir.name, lenient_exc)
                    continue
                if solution is None:
                    self._record_invalid(solution_dir.name, exc)
                    continue
            self._solutions[solution.id] = solution
            self._clear_invalid(solution.id)
            self._clear_invalid(solution_dir.name)

    def _record_invalid(self, key: str, exc: Exception) -> None:
        self._invalid_solutions[key] = str(exc)
        self._invalid_errors[key] = exc

    def _clear_invalid(self, key: str) -> None:
        self._invalid_solutions.pop(key, None)
        self._invalid_errors.pop(key, None)

    def get(self, solution_id: str) -> Solution:
        try:
            return self._solutions[solution_id]
        except KeyError as exc:
            if solution_id in self._invalid_solutions:
                raise SolutionNotFound(
                    f"solution {solution_id!r} is invalid: "
                    f"{self._invalid_solutions[solution_id]}"
                ) from exc
            raise SolutionNotFound(f"solution {solution_id!r} not found") from exc

    def list_all(self) -> list[Solution]:
        return sorted(self._solutions.values(), key=lambda solution: solution.id)

    def list_invalid(self) -> dict[str, str]:
        return dict(self._invalid_solutions)

    def invalid_error(self, key: str) -> Exception | None:
        """返回某个 solution id / 目录名加载失败时的原始异常。

        ``SolutionLoadError`` 表示方案包内容不合法;其它异常(如 ``PermissionError``)
        表示加载环境本身出了问题,不应被当作内容错误。
        """
        return self._invalid_errors.get(key)

    def ids(self) -> frozenset[str]:
        return frozenset(self._solutions)

    def register(self, solution: Solution, *, replace: bool = True) -> None:
        """Register a Solution instance directly.

        Used for solutions that live outside ``builtin/`` (e.g. the user-edited
        Solution under a Solution Generate session's ``solution_name/``) and
        need to be looked up by id for one specific session creation.

        Args:
            solution: The Solution instance to register.
            replace: If ``True`` (default), replace any existing entry with
                the same id (used for built-in / extra-root solutions and for
                the legitimate ``solution_register`` endpoint that copies a
                draft into ``builtin/``). If ``False``, refuse to overwrite
                an existing entry; the caller is expected to fall back to a
                session-scoped lookup path. This guards against a user's
                draft accidentally clobbering a builtin or another user's
                extra-root solution in the process-wide registry.
        """
        if not replace and solution.id in self._solutions:
            raise SolutionCollisionError(
                f"solution {solution.id!r} already registered; pass "
                "replace=True to overwrite or rename the draft"
            )
        self._solutions[solution.id] = solution
        self._clear_invalid(solution.id)

    def get_or_load_from_session(
        self,
        solution_id: str,
        *,
        session_workspace: Path | None,
        skill_registry: Any | None = None,
    ) -> Solution:
        """按 id 取 solution;registry 里没有就回落到 session workspace。

        设计动机:solution registry 是纯内存(只 ``scan_builtin`` builtin/* 目录),
        重启后会丢失用户在 solution_generate 里编辑的 user-solution。测试会话的
        DB 里仍记着 ``solution_id``,但 ``_run_chat`` 在 registry 找不到时直接抛
        ``SolutionNotFound("solution 'xxx' not found")``,表现是"刚开的测试对话
        不能发消息"。

        回落路径:从 ``session_workspace/solution_name/`` 用 lenient loader 重新
        加载,**只**返回加载结果,不再写全局 registry。
        - 测试会话在创建时已经把 source session 的 ``solution_name/`` 整包复制
          到了自己的 workspace,所以这条路径不需要再访问 source session。
        - 编辑会话自己的 ``solution_name/`` 也在这里,正好覆盖"先编辑再开测
          试,中间后端重启"这个时序。
        - 用户的 ``solution_name/`` 布局是 ``solution_name/solution.yaml``(目录名
          不是 id),必须用 lenient loader(``user_solution.load_user_solution_lenient``),
          严格 loader 会因 ``solution_dir.name != manifest.id`` 报错。
        - 调用方拿到 Solution 实例后,通过 ``engine.create_session(...
          session_solution=...)`` 挂到 session-local,或直接用返回值
          (``_run_chat`` 的解析路径)—— 都不再走全局 registry。
        - 加载失败(目录不存在/解析失败/id 不一致)仍按原行为抛 ``SolutionNotFound``。
        """
        if solution_id in self._solutions:
            return self.get(solution_id)
        return self.load_from_session(
            solution_id,
            session_workspace=session_workspace,
            skill_registry=skill_registry,
        )

    def load_from_session(
        self,
        solution_id: str,
        *,
        session_workspace: Path | None,
        skill_registry: Any | None = None,
        relative_path: Path = Path("solution_name"),
    ) -> Solution:
        """只从会话 workspace 加载 Solution，不读取或写入全局 registry。"""
        if session_workspace is None:
            raise SolutionNotFound(f"solution {solution_id!r} not found")
        candidate = session_workspace / relative_path
        if not candidate.is_dir():
            raise SolutionNotFound(f"solution {solution_id!r} not found")
        try:
            # 延迟导入避免循环;lenient loader 不校验目录名,接受用户编辑布局。
            from .user_solution import load_user_solution_lenient
            solution = load_user_solution_lenient(candidate)
        except Exception as exc:
            raise SolutionNotFound(
                f"solution {solution_id!r} not found (fallback load from "
                f"{candidate} failed: {exc})"
            ) from exc
        if solution is None:
            raise SolutionNotFound(
                f"solution {solution_id!r} not found (no solution.yaml in {candidate})"
            )
        if solution.id != solution_id:
            raise SolutionNotFound(
                f"solution {solution_id!r} not found (fallback loaded "
                f"{solution.id!r} from {candidate})"
            )
        # 之前这里会 self.register(solution, replace=True) 把草稿写进全局,导致
        # 一个用户的草稿被任何其他用户通过 /api/solutions 看到 / 跑。
        # 现在不再写全局,调用方按 session-local 路径使用即可(详情页、_run_chat
        # 等都走 get_session_solution → session-local 优先 → workspace 兜底)。
        return solution

    def load_from_dir(
        self,
        solution_dir: Path,
        *,
        skill_registry: Any | None = None,
        register: bool = True,
    ) -> Solution:
        """Load a Solution from a directory and (optionally) register it.

        Args:
            solution_dir: solution 目录路径。
            skill_registry: 用于解析 solution 里的 imported_skills。
            register: ``True`` (默认) 时调用 ``self.register(replace=True)``,
                适用于 builtin/extra-root 扫描。Solution Test Session 等
                需要把草稿挂到 session-local 而不污染全局 registry 的调用方,
                传 ``register=False`` 只拿加载结果。

        Returns:
            加载出来的 Solution 实例。
        """
        solution = self._load_solution(solution_dir, skill_registry=skill_registry)
        if register:
            self.register(solution, replace=True)
        return solution

    def scan_user_sessions(
        self,
        sessions: list[Any],
        *,
        workspace_resolver: Any,
        skill_registry: Any | None = None,
    ) -> int:
        """从已有 user session 的 workspace 校验 solution.yaml 是否仍然有效。

        设计动机:registry 是纯内存,后端重启后会丢失用户在 solution_generate
        里编辑的 user-solution。本方法启动期扫描一次,主要是为了**校验**:
        每个 session workspace 的 ``solution_name/`` 还在不在、id 是否一致、
        是否能加载 —— 任一失败就跳过(让 ``get_or_load_from_session`` 运行期
        再决定怎么报错)。

        **不在全局 registry 写**:之前会 ``register(solution, replace=True)``
        把所有 user draft 写进全局,导致:
        1. 一个用户的草稿 id 撞 builtin 时直接覆盖 builtin;
        2. 所有用户的草稿在 ``/api/solutions`` 里互相可见、能跑。

        现在的语义:本方法只做校验,真正加载由运行期 ``get_or_load_from_session``
        (从 session_workspace 兜底)或者新建 test session 时通过
        ``engine.create_session(session_solution=...)`` 走 session-local
        lookup 完成。每个用户的草稿天然隔离,不会污染其他用户 / builtin。

        Returns:
            校验通过的 session 数量(供调用方打日志)。
        """
        from .user_solution import load_user_solution_lenient

        validated_count = 0
        for session in sessions:
            solution_id = getattr(session, "solution_id", None)
            if not isinstance(solution_id, str) or not solution_id.strip():
                continue
            session_id = getattr(session, "id", None)
            if not isinstance(session_id, str) or not session_id:
                continue
            try:
                user_workspace = workspace_resolver(session_id)
            except Exception:
                continue
            if user_workspace is None:
                continue
            candidate = user_workspace / "solution_name"
            if not candidate.is_dir():
                continue
            solution_yaml = candidate / "solution.yaml"
            if not solution_yaml.is_file():
                continue
            try:
                solution = load_user_solution_lenient(candidate)
            except Exception as exc:
                # 加载失败不阻塞启动;运行期还有 get_or_load_from_session 兜底
                logger.debug(
                    "scan_user_sessions: failed to load solution from %s: %s",
                    candidate, exc,
                )
                continue
            if solution is None:
                continue
            if solution.id != solution_id:
                # id 不一致:session DB 写的是老 id 但 solution.yaml 已经改名。
                # 不写全局,运行期按 not-found 处理。
                continue
            validated_count += 1
        return validated_count

    def __contains__(self, solution_id: object) -> bool:
        return isinstance(solution_id, str) and solution_id in self._solutions

    def _load_solution(self, solution_dir: Path, *, skill_registry: Any | None) -> Solution:
        manifest = load_manifest(solution_dir)
        if solution_dir.name != manifest.id:
            raise SolutionLoadError(
                f"{solution_dir / 'solution.yaml'} id {manifest.id!r} must match directory name"
            )
        _validate_imported_skills(manifest.imported_skills, skill_registry)
        roles = _load_roles(solution_dir, manifest.roles)
        for role in roles:
            _validate_imported_skills(role.imported_skills, skill_registry)
        _validate_local_skill_refs(solution_dir, roles, manifest_version=manifest.manifest_version)
        _validate_skill_collisions(solution_dir, manifest.imported_skills, roles)

        prompt_path = solution_dir / "AGENTS.md.j2"
        prompt_source = prompt_path.read_text(encoding="utf-8") if prompt_path.is_file() else ""
        default_role = roles[0] if len(roles) == 1 and roles[0].id == "default" else None
        if not prompt_source and default_role is not None and default_role.compiled_template is not None:
            role_prompt_path = default_role.setup_dir / "AGENTS.md.j2"
            prompt_source = (
                role_prompt_path.read_text(encoding="utf-8")
                if role_prompt_path.is_file()
                else ""
            )
        compiled_template = compile_template(
            prompt_source,
            name=str(prompt_path),
        )
        return Solution(
            id=manifest.id,
            name=manifest.name,
            version=manifest.version,
            layout_type=manifest.layout_type,
            description=manifest.description,
            initial_mode=manifest.initial_mode or (
                default_role.initial_mode if default_role is not None else None
            ),
            initial_message=manifest.initial_message or (
                default_role.initial_message if default_role is not None else None
            ),
            preview=manifest.preview or (default_role.preview if default_role is not None else None),
            imported_skills=manifest.imported_skills,
            skill_tools_enabled=manifest.skill_tools_enabled,
            discoverable=manifest.discoverable,
            roles=roles,
            data=manifest.data,
            ui_config=manifest.ui_config,
            source_dir=solution_dir.resolve(),
            compiled_template=compiled_template,
        )


def _safe_read_prompt(prompt_path: Path, solution_dir: Path) -> str:
    """Read AGENTS.md.j2 safely: skip symlinks and verify path is within solution_dir."""
    if not prompt_path.is_file() or prompt_path.is_symlink():
        return ""
    try:
        prompt_path.resolve(strict=True).relative_to(solution_dir.resolve())
    except (OSError, ValueError):
        return ""
    try:
        return prompt_path.read_text(encoding="utf-8")
    except OSError:
        return ""


def _load_roles(
    solution_dir: Path,
    role_manifests: tuple[Any, ...],
) -> tuple[BizRole, ...]:
    roles: list[BizRole] = []
    for role_manifest in role_manifests:
        setup_dir = (solution_dir / "roles" / role_manifest.id).resolve()
        if not setup_dir.is_dir():
            raise SolutionLoadError(
                f"{solution_dir / 'solution.yaml'} role {role_manifest.id!r} "
                f"requires directory roles/{role_manifest.id}"
            )
        loaded_manifest = load_role_manifest(setup_dir)
        if loaded_manifest.id != role_manifest.id:
            raise SolutionLoadError(
                f"{setup_dir / 'role.yaml'} id {loaded_manifest.id!r} "
                f"must match roles entry {role_manifest.id!r}"
            )
        role_manifest = loaded_manifest
        prompt_path = setup_dir / "AGENTS.md.j2"
        prompt_source = _safe_read_prompt(prompt_path, solution_dir)
        roles.append(
            BizRole(
                id=role_manifest.id,
                name=role_manifest.name,
                version=role_manifest.version,
                description=role_manifest.description,
                layout_type=role_manifest.layout_type,
                initial_mode=role_manifest.initial_mode,
                initial_message=role_manifest.initial_message,
                preview=role_manifest.preview,
                local_skills=role_manifest.local_skills,
                imported_skills=role_manifest.imported_skills,
                private_skills_enabled=role_manifest.private_skills_enabled,
                setup_dir=setup_dir,
                compiled_template=compile_template(prompt_source, name=str(prompt_path)),
            )
        )
    return tuple(roles)


def _validate_imported_skills(imported_skills: tuple[str, ...], skill_registry: Any | None) -> None:
    if not imported_skills:
        return
    if skill_registry is None:
        raise SolutionLoadError("imported_skills requires a SkillRegistry")
    for skill_id in imported_skills:
        if hasattr(skill_registry, "has"):
            if skill_registry.has(skill_id):
                continue
            raise SolutionLoadError(f"imported_skills: {skill_id} not in registry")
        if hasattr(skill_registry, "get"):
            try:
                skill_registry.get(skill_id)
                continue
            except KeyError:
                raise SolutionLoadError(f"imported_skills: {skill_id} not in registry") from None
        raise SolutionLoadError("skill_registry must provide has() or get()")


def _validate_local_skill_refs(
    solution_dir: Path,
    roles: tuple[BizRole, ...],
    *,
    manifest_version: int,
) -> None:
    for role in roles:
        if manifest_version >= 3 and (role.setup_dir / "skills").exists():
            raise SolutionLoadError(
                f"{role.setup_dir / 'skills'} is not supported in manifest_version 3; "
                "move skills to solution/skills and reference them with local_skills"
            )
        for skill_id in role.local_skills:
            _validate_relative_skill_id(skill_id, solution_dir / "roles" / role.id / "role.yaml")
            # skills/<id>/ 或 skills/builtin/<id>/ 任一存在即可
            if not (resolve_local_skill_dir(solution_dir / "skills", skill_id) / "SKILL.md").is_file():
                raise SolutionLoadError(
                    f"{solution_dir / 'roles' / role.id / 'role.yaml'} local_skills: "
                    f"{skill_id} not found in solution skills"
                )


def _validate_relative_skill_id(skill_id: str, source: Path) -> None:
    path = Path(skill_id)
    if path.is_absolute() or ".." in path.parts:
        raise SolutionLoadError(f"{source} local_skills contains invalid skill id {skill_id!r}")


def _validate_skill_collisions(
    solution_dir: Path,
    imported_skills: tuple[str, ...],
    roles: tuple[BizRole, ...],
) -> None:
    for role in roles:
        role_seen: set[str] = set()
        if role.private_skills_enabled:
            private_root = role.setup_dir / "skills"
            if private_root.is_dir():
                for skill_dir in _iter_skill_dirs(private_root):
                    _add_skill_name(skill_dir.relative_to(private_root).as_posix(), role_seen, solution_dir)
        for skill_id in imported_skills:
            _add_skill_name(skill_id, role_seen, solution_dir)
        for skill_id in role.local_skills:
            _add_skill_name(skill_id, role_seen, solution_dir)
        for skill_id in role.imported_skills:
            _add_skill_name(skill_id, role_seen, solution_dir)


def _add_skill_name(name: str, seen: set[str], solution_dir: Path) -> None:
    if name in seen:
        raise SolutionLoadError(f"{solution_dir} has skill path conflict for {name!r}")
    seen.add(name)

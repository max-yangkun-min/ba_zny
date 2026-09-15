"""Registry for built-in Blade Agent solutions."""

from __future__ import annotations

import importlib.resources as resources
import logging
from pathlib import Path
from typing import Any

from .constants import REQUIRED_BUILTIN_SOLUTION_IDS
from .manifest import SolutionLoadError, load_manifest, load_role_manifest
from .model import BizRole, Solution
from .prompt_renderer import compile_template
from .ref import (
    BuiltinSolutionRef,
    SolutionRef,
    solution_ref_manifest_id,
)
from .skill_sync import _iter_skill_dirs, resolve_local_skill_dir

logger = logging.getLogger(__name__)


class SolutionNotFound(KeyError):
    """Raised when a solution id is not registered."""


class SolutionRegistry:
    def __init__(self) -> None:
        self._solutions: dict[str, Solution] = {}
        self._builtin_sources: dict[str, Path] = {}
        self._invalid_solutions: dict[str, str] = {}
        # 同时留下原始异常:调用方需要区分"方案包写错了"和"加载时机器出问题了",
        # 光看 str(exc) 分不出来。
        self._invalid_errors: dict[str, Exception] = {}

    @classmethod
    def scan_builtin(
        cls,
        *,
        skill_registry: Any | None = None,
    ) -> SolutionRegistry:
        """只扫描随 BA 镜像交付的内置 Solution。"""
        registry = cls()
        builtin_root = resources.files(__package__).joinpath("builtin")
        with resources.as_file(builtin_root) as root:
            registry.scan(root, skill_registry=skill_registry)
        registry._builtin_sources = {
            solution.id: solution.source_dir for solution in registry.list_all()
        }
        for solution_id in REQUIRED_BUILTIN_SOLUTION_IDS:
            try:
                registry.get(solution_id)
            except SolutionNotFound as exc:
                reason = registry.list_invalid().get(solution_id)
                suffix = f": {reason}" if reason else ""
                raise SolutionLoadError(
                    f"required builtin solution {solution_id!r} failed to load{suffix}"
                ) from exc
        return registry

    def is_builtin(self, solution_id: str) -> bool:
        """当前注册项是否确实来自 BA 随镜像交付的内置目录。"""
        solution = self._solutions.get(solution_id)
        builtin_source = self._builtin_sources.get(solution_id)
        return bool(
            solution is not None
            and builtin_source is not None
            and solution.source_dir == builtin_source
        )

    def scan(
        self,
        root: Path,
        *,
        skill_registry: Any | None = None,
    ) -> None:
        for solution_dir in sorted(root.iterdir(), key=lambda item: item.name):
            if not solution_dir.is_dir() or solution_dir.name.startswith("."):
                continue
            if solution_dir.name.endswith(".blade-build"):
                continue
            if solution_dir.name == "default" and not (solution_dir / "solution.yaml").exists():
                continue
            try:
                solution = self._load_solution(
                    solution_dir,
                    skill_registry=skill_registry,
                    builtin=True,
                )
            except Exception as exc:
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

    def load_from_dir(
        self,
        solution_dir: Path,
        *,
        skill_registry: Any | None = None,
        solution_ref: SolutionRef | None = None,
    ) -> Solution:
        """Load one request-scoped Solution without registering it globally.

        Args:
            solution_dir: solution 目录路径。
            skill_registry: 用于解析 solution 里的 imported_skills。
        Returns:
            加载出来的 Solution 实例。
        """
        return self._load_solution(
            solution_dir,
            skill_registry=skill_registry,
            solution_ref=solution_ref,
        )

    def load_snapshot(
        self,
        solution_id: str,
        snapshot_dir: Path,
        *,
        skill_registry: Any | None = None,
        solution_ref: SolutionRef | None = None,
        validate_imported_skills: bool = True,
    ) -> Solution:
        """严格加载会话快照，同时以显式 ID 代替目录名校验。"""
        if not snapshot_dir.is_dir():
            raise SolutionNotFound(f"solution {solution_id!r} not found")
        try:
            solution = self._load_solution(
                snapshot_dir,
                skill_registry=skill_registry,
                require_matching_dir_name=False,
                solution_ref=solution_ref,
                validate_imported_skills=validate_imported_skills,
            )
        except Exception as exc:
            raise SolutionNotFound(
                f"solution {solution_id!r} snapshot is invalid: {exc}"
            ) from exc
        if solution.id != solution_id:
            raise SolutionNotFound(
                f"solution {solution_id!r} snapshot contains {solution.id!r}"
            )
        return solution

    def __contains__(self, solution_id: object) -> bool:
        return isinstance(solution_id, str) and solution_id in self._solutions

    def _load_solution(
        self,
        solution_dir: Path,
        *,
        skill_registry: Any | None,
        require_matching_dir_name: bool = True,
        solution_ref: SolutionRef | None = None,
        builtin: bool = False,
        validate_imported_skills: bool = True,
    ) -> Solution:
        manifest = load_manifest(solution_dir)
        resolved_ref = (
            BuiltinSolutionRef(name=manifest.id) if builtin else solution_ref
        )
        expected_dir_name = resolved_ref.name if resolved_ref is not None else manifest.id
        if require_matching_dir_name and solution_dir.name != expected_dir_name:
            raise SolutionLoadError(
                f"{solution_dir / 'solution.yaml'} id {manifest.id!r} must match "
                f"package name {expected_dir_name!r}"
            )
        if (
            resolved_ref is not None
            and manifest.id != solution_ref_manifest_id(resolved_ref)
        ):
            raise SolutionLoadError(
                f"{solution_dir / 'solution.yaml'} id {manifest.id!r} must equal "
                f"{solution_ref_manifest_id(resolved_ref)!r}",
                field="id",
                value=manifest.id,
                allowed=(solution_ref_manifest_id(resolved_ref),),
            )
        if validate_imported_skills:
            _validate_imported_skills(manifest.imported_skills, skill_registry)
        roles = _load_roles(solution_dir, manifest.roles)
        if validate_imported_skills:
            for role in roles:
                _validate_imported_skills(role.imported_skills, skill_registry)
        _validate_local_skill_refs(solution_dir, roles, manifest_version=manifest.manifest_version)
        validate_prefill_skills(manifest.imported_skills, roles)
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
            manifest_id=manifest.id,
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
            ref=resolved_ref,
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
                prefill_skills=role_manifest.prefill_skills,
                private_skills_enabled=role_manifest.private_skills_enabled,
                setup_dir=setup_dir,
                compiled_template=compile_template(prompt_source, name=str(prompt_path)),
            )
        )
    return tuple(roles)


def validate_prefill_skills(
    solution_imported: tuple[str, ...], roles: tuple[BizRole, ...]
) -> None:
    for role in roles:
        visible = set(solution_imported) | set(role.local_skills) | set(role.imported_skills)
        unknown = [skill_id for skill_id in role.prefill_skills if skill_id not in visible]
        if unknown:
            raise SolutionLoadError(
                f"role {role.id!r} prefill_skills contains skills not visible to the role: "
                f"{', '.join(unknown)}"
            )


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

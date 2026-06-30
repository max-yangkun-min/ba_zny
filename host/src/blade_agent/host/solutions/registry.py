"""Registry for built-in Blade Agent solutions."""

from __future__ import annotations

import importlib.resources as resources
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from .manifest import SolutionLoadError, load_manifest, load_role_manifest
from .model import BizRole, Solution
from .prompt_renderer import compile_template
from .skill_sync import _iter_skill_dirs, resolve_local_skill_dir


class SolutionNotFound(KeyError):
    """Raised when a solution id is not registered."""


class SolutionRegistry:
    def __init__(self) -> None:
        self._solutions: dict[str, Solution] = {}
        self._invalid_solutions: dict[str, str] = {}

    @classmethod
    def scan_builtin(
        cls,
        *,
        skill_registry: Any | None = None,
        extra_roots: Sequence[Path] = (),
    ) -> SolutionRegistry:
        """扫内置 solution;``extra_roots`` 追加扫用户态/项目目录(后者同 id 覆盖前者)。"""
        registry = cls()
        builtin_root = resources.files(__package__).joinpath("builtin")
        with resources.as_file(builtin_root) as root:
            registry.scan(root, skill_registry=skill_registry)
        for extra in extra_roots:
            extra = Path(extra)
            if extra.is_dir():
                registry.scan(extra, skill_registry=skill_registry)
        return registry

    def scan(self, root: Path, *, skill_registry: Any | None = None) -> None:
        for solution_dir in sorted(root.iterdir(), key=lambda item: item.name):
            if not solution_dir.is_dir() or solution_dir.name.startswith("."):
                continue
            if solution_dir.name == "default" and not (solution_dir / "solution.yaml").exists():
                continue
            try:
                solution = self._load_solution(solution_dir, skill_registry=skill_registry)
            except Exception as exc:
                self._invalid_solutions[solution_dir.name] = str(exc)
                continue
            self._solutions[solution.id] = solution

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

    def ids(self) -> frozenset[str]:
        return frozenset(self._solutions)

    def __contains__(self, solution_id: object) -> bool:
        return isinstance(solution_id, str) and solution_id in self._solutions

    def _load_solution(self, solution_dir: Path, *, skill_registry: Any | None) -> Solution:
        manifest = load_manifest(solution_dir)
        if solution_dir.name != manifest.id:
            raise SolutionLoadError(
                f"{solution_dir / 'solution.yaml'} id {manifest.id!r} must match directory name"
            )
        _validate_imported_skills(manifest.imported_skills, skill_registry)
        roles = _load_roles(solution_dir, manifest.roles, manifest_version=manifest.manifest_version)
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
            roles=roles,
            data=manifest.data,
            ui_config=manifest.ui_config,
            source_dir=solution_dir.resolve(),
            compiled_template=compiled_template,
        )


def _load_roles(
    solution_dir: Path,
    role_manifests: tuple[Any, ...],
    *,
    manifest_version: int,
) -> tuple[BizRole, ...]:
    if not role_manifests:
        prompt_path = solution_dir / "AGENTS.md.j2"
        prompt_source = prompt_path.read_text(encoding="utf-8") if prompt_path.is_file() else ""
        return (
            BizRole(
                id="default",
                name="默认角色",
                version="",
                setup_dir=solution_dir.resolve(),
                compiled_template=compile_template(prompt_source, name=str(prompt_path)),
            ),
        )

    roles: list[BizRole] = []
    for role_manifest in role_manifests:
        setup_dir = (solution_dir / "roles" / role_manifest.id).resolve()
        if not setup_dir.is_dir():
            raise SolutionLoadError(
                f"{solution_dir / 'solution.yaml'} role {role_manifest.id!r} "
                f"requires directory roles/{role_manifest.id}"
            )
        if manifest_version >= 3:
            loaded_manifest = load_role_manifest(setup_dir)
            if loaded_manifest.id != role_manifest.id:
                raise SolutionLoadError(
                    f"{setup_dir / 'role.yaml'} id {loaded_manifest.id!r} "
                    f"must match roles entry {role_manifest.id!r}"
                )
            role_manifest = loaded_manifest
        prompt_path = setup_dir / "AGENTS.md.j2"
        prompt_source = prompt_path.read_text(encoding="utf-8") if prompt_path.is_file() else ""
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

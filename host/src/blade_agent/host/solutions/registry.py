"""Registry for built-in Blade Agent solutions."""

from __future__ import annotations

import importlib.resources as resources
from pathlib import Path
from typing import Any

from .manifest import SolutionLoadError, load_manifest
from .model import BizRole, Solution
from .prompt_renderer import compile_template
from .skill_sync import _iter_skill_dirs


class SolutionNotFound(KeyError):
    """Raised when a solution id is not registered."""


class SolutionRegistry:
    def __init__(self) -> None:
        self._solutions: dict[str, Solution] = {}
        self._invalid_solutions: dict[str, str] = {}

    @classmethod
    def scan_builtin(cls, *, skill_registry: Any | None = None) -> SolutionRegistry:
        registry = cls()
        builtin_root = resources.files(__package__).joinpath("builtin")
        with resources.as_file(builtin_root) as root:
            registry.scan(root, skill_registry=skill_registry)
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
        _validate_skill_collisions(solution_dir, manifest.imported_skills)

        prompt_path = solution_dir / "AGENTS.md.j2"
        prompt_source = prompt_path.read_text(encoding="utf-8") if prompt_path.is_file() else ""
        compiled_template = compile_template(
            prompt_source,
            name=str(prompt_path),
        )
        roles = _load_roles(solution_dir, manifest.roles)
        return Solution(
            id=manifest.id,
            name=manifest.name,
            version=manifest.version,
            layout_type=manifest.layout_type,
            description=manifest.description,
            initial_mode=manifest.initial_mode,
            initial_message=manifest.initial_message,
            imported_skills=manifest.imported_skills,
            skill_tools_enabled=manifest.skill_tools_enabled,
            roles=roles,
            data=manifest.data,
            source_dir=solution_dir.resolve(),
            compiled_template=compiled_template,
        )


def _load_roles(solution_dir: Path, role_manifests: tuple[Any, ...]) -> tuple[BizRole, ...]:
    if not role_manifests:
        prompt_path = solution_dir / "AGENTS.md.j2"
        prompt_source = prompt_path.read_text(encoding="utf-8") if prompt_path.is_file() else ""
        return (
            BizRole(
                id="default",
                name="默认角色",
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
        prompt_path = setup_dir / "AGENTS.md.j2"
        prompt_source = prompt_path.read_text(encoding="utf-8") if prompt_path.is_file() else ""
        roles.append(
            BizRole(
                id=role_manifest.id,
                name=role_manifest.name,
                description=role_manifest.description,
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


def _validate_skill_collisions(solution_dir: Path, imported_skills: tuple[str, ...]) -> None:
    seen: set[str] = set()
    private_root = solution_dir / "skills"
    if private_root.is_dir():
        for skill_dir in _iter_skill_dirs(private_root):
            _add_skill_name(skill_dir.relative_to(private_root).as_posix(), seen, solution_dir)
    for skill_id in imported_skills:
        _add_skill_name(skill_id, seen, solution_dir)


def _add_skill_name(name: str, seen: set[str], solution_dir: Path) -> None:
    if name in seen:
        raise SolutionLoadError(f"{solution_dir} has skill path conflict for {name!r}")
    seen.add(name)

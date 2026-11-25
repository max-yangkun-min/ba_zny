"""Skill-related Engine helpers."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
from collections.abc import Callable, Iterator
from dataclasses import replace
from pathlib import Path
from typing import TYPE_CHECKING, Any, TypeVar

from .skills import canonical_to_disk
from .skills.builtin_source import builtin_skill_content
from .skills.path_display import session_skill_display_path
from .skills.registry import SkillMeta, _matches_query
from .skills.frontmatter import extract_skill_attrs_from_content

if TYPE_CHECKING:
    from .skills import SkillMeta

logger = logging.getLogger(__name__)

_T = TypeVar("_T")


def _skill_has_flow(meta: SkillMeta) -> bool:
    """主体是固定流程(flows/main.yaml)。扫目录时就记在 meta 上(会话目录有缓存),
    Hub 搜索结果按 Hub 报的字段——这里不碰文件系统,/ 菜单的请求在事件循环上。"""
    return bool(meta.has_flow)


class EngineSkillMixin:
    _SKILL_REF_RE = re.compile(r"\[\[([^\]]+)\]\]")

    _active_registry_tokens: dict[str, str]

    def run_session_skill_mutation(
        self,
        session_id: str,
        mutation: Callable[[], _T],
        *,
        timeout: float = 30.0,
    ) -> _T:
        """Run one session Skill tree mutation under its domain lock."""
        skill_root = self._session_manager.sandbox_skill_root(session_id)
        with self._session_skill_mutations.lock(skill_root, timeout=timeout):
            return mutation()

    async def run_session_skill_mutation_async(
        self,
        session_id: str,
        mutation: Callable[[], _T],
        *,
        timeout: float = 30.0,
    ) -> _T:
        """Acquire and hold the blocking mutation lock outside the event loop."""
        return await asyncio.to_thread(
            self.run_session_skill_mutation,
            session_id,
            mutation,
            timeout=timeout,
        )

    def with_session_skills(self, session_id: str, operation: Callable[[], _T]) -> _T:
        """Recover the tree, then hold its lock for a read or incremental write."""
        def run() -> _T:
            self._read_session_solution(session_id)
            return operation()

        return self.run_session_skill_mutation(session_id, run)

    async def with_session_skills_async(
        self, session_id: str, operation: Callable[[], _T]
    ) -> _T:
        return await asyncio.to_thread(self.with_session_skills, session_id, operation)

    def _resolve_session_registry_token(self, session_id: str) -> str | None:
        from .run_credentials import run_registry_token
        scoped, token = run_registry_token(session_id)
        if scoped:
            return token
        return self._active_registry_tokens.get(session_id)

    @contextlib.contextmanager
    def _scoped_registry_token(
        self,
        session_id: str,
        token: str | None,
    ) -> Iterator[None]:
        if not token:
            yield
            return
        previous = self._active_registry_tokens.get(session_id)
        self._active_registry_tokens[session_id] = token
        try:
            yield
        finally:
            if self._active_registry_tokens.get(session_id) is token:
                if previous is None:
                    self._active_registry_tokens.pop(session_id, None)
                else:
                    self._active_registry_tokens[session_id] = previous

    def search_skills(
        self,
        query: str,
        *,
        top_k: int = 10,
        registry_token: str | None = None,
        include_builtin: bool = True,
    ) -> list[Any]:
        results, _hub_error = self.search_skills_with_status(
            query,
            top_k=top_k,
            registry_token=registry_token,
            include_builtin=include_builtin,
        )
        return results

    def search_skills_with_status(
        self,
        query: str,
        *,
        top_k: int = 10,
        registry_token: str | None = None,
        include_builtin: bool = True,
    ) -> tuple[list[Any], str | None]:
        """技能补全菜单的搜索源：本地技能和 Blade Hub 各占一半名额。

        本地技能一多就会把 Hub 结果整个挤出 ``top_k``，用户在搜索框里
        永远看不到还没安装的 Hub 技能。这里给本地留一半（至少 1 个）、
        其余让给 Hub；任一侧不够时另一侧补满。Hub 不可用时保留本地结果，
        并把远端失败原因单独返回。
        """
        from .skills.registry_errors import SkillHubError

        local_by_id = {meta.skill_id: meta for meta in self._local_skill_candidates()}
        local_matches = [
            meta
            for meta in local_by_id.values()
            if (include_builtin or meta.source_kind != "container")
            and _matches_query(
                query,
                meta.skill_id,
                meta.display_name,
                meta._parsed_name,
                meta.description,
            )
        ]
        hub_error: str | None = None
        try:
            raw_hub_matches = self._skill_registry.search_hub(
                query,
                top_k=top_k
                + (
                    sum(
                        meta.source_kind == "container" for meta in local_by_id.values()
                    )
                    if not include_builtin
                    else 0
                ),
                registry_token=registry_token,
            )
        except SkillHubError as exc:
            logger.warning(
                "Hub search unavailable during combined skill search; keeping local matches: %s",
                exc,
            )
            hub_error = str(exc)
            raw_hub_matches = []

        hub_matches = [
            replace(
                meta,
                local=True,
                source_kind=local_by_id[meta.skill_id].source_kind,
                has_flow=local_by_id[meta.skill_id].has_flow,
            )
            if meta.skill_id in local_by_id
            else meta
            for meta in raw_hub_matches
        ]

        if not include_builtin:
            hub_matches = [
                meta for meta in hub_matches if meta.source_kind != "container"
            ]

        local_quota = max(1, top_k // 2)
        results = list(local_matches[:local_quota])
        seen = {meta.skill_id for meta in results}
        for meta in [*hub_matches, *local_matches[local_quota:]]:
            if len(results) >= top_k:
                break
            if meta.skill_id in seen:
                continue
            seen.add(meta.skill_id)
            results.append(meta)
        return [self._skill_search_result(meta) for meta in results], hub_error

    def _local_skill_candidates(self) -> list[SkillMeta]:
        """内置技能排在前面，且优先于技能目录里的同名技能。"""
        by_id = {meta.skill_id: meta for meta in self._builtin_skills}
        return list(by_id.values())

    def list_skills(self) -> list[dict[str, Any]]:
        skills = sorted(
            self._local_skill_candidates(), key=lambda meta: meta.skill_id.lower()
        )
        return [
            self._container_skill_summary(meta)
            if meta.source_kind == "container"
            else self._skill_summary(meta)
            for meta in skills
        ]

    def get_skill(
        self,
        skill_name: str,
        *,
        registry_token: str | None = None,
        installed_only: bool = False,
    ) -> dict[str, Any] | None:
        for meta in self._builtin_skills:
            if skill_name in meta.aliases():
                return self._skill_detail(meta, builtin_skill_content(meta))
        content = self._skill_registry.fetch_remote_content(
            skill_name,
            registry_token=registry_token,
            installed_only=installed_only,
        )
        if content is None:
            return None
        name, description, sandbox_type, agent, stages, parallel_modes = (
            extract_skill_attrs_from_content(content, skill_name)
        )
        meta = SkillMeta(
            skill_id=skill_name, display_name=name if name != skill_name else "",
            dir_name=canonical_to_disk(skill_name), description=description,
            local=False, sandbox_type=sandbox_type, agent=agent,
            stages=stages, parallel_modes=parallel_modes,
        )
        return self._skill_detail(meta, content)

    async def get_skill_stats(
        self,
        session_id: str,
        *,
        registry_token: str | None = None,
    ) -> dict[str, Any]:
        return await asyncio.to_thread(self._read_skill_stats, session_id, registry_token)

    def _read_skill_stats(self, session_id: str, registry_token: str | None) -> dict[str, Any]:
        session_skills = self.with_session_skills(
            session_id,
            lambda: self._skill_registry.get_session_skills(
                self._session_manager.sandbox_skill_root(session_id)
            ),
        )
        seen = {s.skill_id for s in self._builtin_skills}
        loaded = list(self._builtin_skills) + [
            skill for skill in session_skills if skill.skill_id not in seen
        ]
        remote_connected, installed_skill_count = (
            self._skill_registry.count_installed_skills(registry_token)
        )
        return {
            "loaded_skill_count": len(loaded),
            "loaded_skill_names": [skill.skill_id for skill in loaded],
            "remote_configured": self._skill_registry.remote_configured,
            "remote_connected": remote_connected,
            "installed_skill_count": installed_skill_count,
        }

    def get_global_skill_stats(
        self, registry_token: str | None = None
    ) -> dict[str, Any]:
        remote_connected, installed_skill_count = (
            self._skill_registry.count_installed_skills(registry_token)
        )
        return {
            "remote_configured": self._skill_registry.remote_configured,
            "remote_connected": remote_connected,
            "installed_skill_count": installed_skill_count,
        }

    async def list_session_skills(self, session_id: str) -> list[dict[str, Any]]:
        return await self.with_session_skills_async(
            session_id, lambda: self._read_session_skills(session_id)
        )

    def _read_session_skills(self, session_id: str) -> list[dict[str, Any]]:
        session_dir = self._session_manager.sandbox_skill_root(session_id)
        resolved_session_dir = session_dir.resolve()
        display_root = self._session_skill_display_root(session_id)
        session_skills = self._skill_registry.get_session_skills(session_dir)
        builtin_skills = list(self._builtin_skills)
        summaries = [self._container_skill_summary(meta) for meta in builtin_skills]
        seen = {meta.skill_id for meta in builtin_skills}
        summaries.extend(
            self._skill_summary(
                meta,
                path=session_skill_display_path(
                    meta.md_path,
                    session_skill_root=resolved_session_dir,
                    session_skill_display_root=display_root,
                ),
            )
            for meta in session_skills
            if meta.skill_id not in seen
        )
        return summaries

    @staticmethod
    def _container_skill_summary(meta: SkillMeta) -> dict[str, Any]:
        """全局容器 skill 的 summary：md_path 是容器路径，不读宿主文件。"""
        return {
            "skill_id": meta.skill_id,
            "display_name": meta.display_name or meta._parsed_name or "",
            "dir_name": meta.dir_name,
            "description": meta.description,
            "path": meta.md_path,
            "references": [],
            "local": meta.local,
            "builtin": meta.source_kind == "container",
            "has_flow": _skill_has_flow(meta),
        }

    def reset_skill_test(
        self,
        session_id: str,
    ) -> bool:
        session = self.get_session(session_id)
        if session is None:
            return False

        self._session_manager.reset_history(session_id)
        self._skill_registry.invalidate_session_skills(self._session_manager.sandbox_skill_root(session_id))

        return True

    @classmethod
    def _extract_skill_references(cls, content: str) -> list[str]:
        seen: set[str] = set()
        references: list[str] = []
        for match in cls._SKILL_REF_RE.finditer(content):
            reference = match.group(1).strip()
            if not reference or reference in seen:
                continue
            seen.add(reference)
            references.append(reference)
        return references

    def _skill_search_result(self, meta: SkillMeta) -> dict[str, Any]:
        return {
            "skill_id": meta.skill_id,
            "display_name": meta.display_name or meta._parsed_name or "",
            "dir_name": meta.dir_name,
            "description": meta.description,
            "local": meta.local,
            "builtin": meta.source_kind == "container",
            "installed": True if meta.local else bool(meta.installed),
            "has_flow": _skill_has_flow(meta),
        }

    def _skill_summary(
        self, meta: SkillMeta, *, path: str | None = None
    ) -> dict[str, Any]:
        """Return API skill metadata.

        ``dir_name`` is display-only directory text such as ``org/skill``. It is
        not a stable identity, URL segment, React key, or cache key; use
        ``skill_id`` for those purposes.
        """

        content = Path(meta.md_path).read_text(encoding="utf-8") if meta.md_path else ""
        return {
            "skill_id": meta.skill_id,
            "display_name": meta.display_name or meta._parsed_name or "",
            "dir_name": meta.dir_name,
            "description": meta.description,
            "path": path or "",
            "references": self._extract_skill_references(content),
            "local": meta.local,
            "builtin": meta.source_kind == "container",
            "has_flow": _skill_has_flow(meta),
        }

    def _skill_detail(self, meta: SkillMeta, content: str) -> dict[str, Any]:
        """Return detailed API skill metadata.

        ``dir_name`` comes from ``_skill_summary`` and is only for display.
        """

        detail = (
            self._container_skill_summary(meta)
            if meta.source_kind == "container"
            else self._skill_summary(meta)
        )
        detail["references"] = self._extract_skill_references(content)
        detail["content"] = content
        detail["stages"] = [
            {
                "id": stage.id,
                "name": stage.name,
                "steps": [{"n": step.n, "label": step.label} for step in stage.steps],
            }
            for stage in meta.stages
        ]
        detail["parallel_modes"] = [
            {
                "id": mode.id,
                "name": mode.name,
                "prompt_hint": mode.prompt_hint,
            }
            for mode in meta.parallel_modes
        ]
        return detail

"""Skill-related Engine helpers."""

from __future__ import annotations

import contextlib
import logging
import re
import shutil
import threading
import time
from collections.abc import Iterator
from pathlib import Path
from typing import TYPE_CHECKING, Any

from .sessions import SessionStatus
from .skills import canonical_to_disk, resolve_skill_id

if TYPE_CHECKING:
    from .skills import SkillMeta

logger = logging.getLogger(__name__)

_AUTO_DOWNLOAD_INSTALLED_SKILL_LIMIT = 5
_AUTO_DOWNLOAD_USER_CACHE_TTL_SECONDS = 60.0


def _string_field(item: dict[str, object], key: str) -> str:
    value = item.get(key)
    return value.strip() if isinstance(value, str) else ""


class EngineSkillMixin:
    _SKILL_REF_RE = re.compile(r"\[\[([^\]]+)\]\]")

    _active_registry_tokens: dict[str, str]

    def _resolve_session_registry_token(self, session_id: str) -> str | None:
        return self._active_registry_tokens.get(session_id)

    @contextlib.contextmanager
    def _scoped_registry_token(
        self, session_id: str, token: str | None,
    ) -> Iterator[None]:
        if not token:
            yield
            return
        previous = self._active_registry_tokens.get(session_id)
        self._active_registry_tokens[session_id] = token
        try:
            yield
        finally:
            # Only restore if we still own the entry (same identity).
            # Protects against overlapping chats clearing each other's token.
            if self._active_registry_tokens.get(session_id) is token:
                if previous is None:
                    self._active_registry_tokens.pop(session_id, None)
                else:
                    self._active_registry_tokens[session_id] = previous

    def search_skills(
        self, query: str, *, top_k: int = 10, registry_token: str | None = None,
    ) -> list[Any]:
        return [
            self._skill_search_result(meta)
            for meta in self._skill_registry.search(
                query, top_k=top_k, registry_token=registry_token,
            )
        ]

    def list_skills(self) -> list[dict[str, Any]]:
        skills = sorted(
            self._skill_registry.all_unique(),
            key=lambda meta: meta.skill_id.lower(),
        )
        return [self._skill_summary(meta) for meta in skills]

    def get_skill(
        self,
        skill_name: str,
        *,
        registry_token: str | None = None,
        installed_only: bool = False,
    ) -> dict[str, Any] | None:
        if self._skill_registry.has(skill_name):
            meta = self._skill_registry.get(skill_name)
            content = self._skill_registry.get_content(skill_name)
            return self._skill_detail(meta, content)

        # 本地没有 = 没装：远程拉取时 installed_only 决定拿真内容还是「未安装」提示。
        content = self._skill_registry.fetch_remote_content(
            skill_name,
            registry_token=registry_token,
            installed_only=installed_only,
        )
        if content is None:
            return None
        return {
            "skill_id": skill_name,
            "display_name": "",
            "dir_name": canonical_to_disk(skill_name),
            "description": "",
            "path": "",
            "references": self._extract_skill_references(content),
            "local": False,
            "content": content,
        }

    async def _peek_global_skills(self, session_id: str) -> list:
        """读沙盒全局 ~/.agents/skills（非创建，仅容器已存在时）。失败返回空。"""
        resolver = getattr(self._execution_runtime, "peek_sandbox_skills", None)
        if resolver is None:
            return []
        try:
            return await resolver(session_id)
        except Exception:
            return []

    async def get_skill_stats(
        self,
        session_id: str,
        *,
        registry_token: str | None = None,
    ) -> dict[str, Any]:
        session_skills = self._skill_registry.get_session_skills(
            self._session_manager.sandbox_skill_root(session_id)
        )
        # 并入全局 skill（内置 + npx -g 装的），与智能体 <available_skills> 一致；
        # 按 skill_id 去重，会话级优先。
        seen = {s.skill_id for s in session_skills}
        global_skills = [
            g for g in await self._peek_global_skills(session_id) if g.skill_id not in seen
        ]
        loaded = list(session_skills) + global_skills
        remote_connected, installed_skill_count = self._skill_registry.count_installed_skills(
            registry_token
        )
        return {
            "loaded_skill_count": len(loaded),
            "loaded_skill_names": [skill.skill_id for skill in loaded],
            "remote_configured": self._skill_registry.remote_configured,
            "remote_connected": remote_connected,
            "installed_skill_count": installed_skill_count,
        }

    def get_global_skill_stats(self, registry_token: str | None = None) -> dict[str, Any]:
        remote_connected, installed_skill_count = self._skill_registry.count_installed_skills(
            registry_token
        )
        return {
            "remote_configured": self._skill_registry.remote_configured,
            "remote_connected": remote_connected,
            "installed_skill_count": installed_skill_count,
        }

    def auto_download_installed_skills_for_session(
        self,
        session_id: str,
        *,
        registry_token: str | None = None,
    ) -> list[str]:
        """Best-effort preload for small personal skill sets.

        ``blade skill use`` already downloads installed remote skills into the
        session skill root via ``resolve_skill(..., installed_only=True)``.
        This helper reuses that exact path when the user's installed set is
        small enough that choosing/searching first only adds friction.
        """
        if not registry_token:
            return []
        session_skill_root = self._session_manager.sandbox_skill_root(session_id)
        get_session = getattr(self, "get_session", None)
        session = get_session(session_id) if callable(get_session) else None
        user_id = str(getattr(session, "user_id", "") or session_id)
        locks_guard = getattr(self, "_auto_skill_user_locks_guard", None)
        if locks_guard is None:
            self._auto_skill_user_locks = {}
            self._auto_skill_user_cache = {}
            locks_guard = self._auto_skill_user_locks_guard = threading.Lock()
        with locks_guard:
            lock = self._auto_skill_user_locks.setdefault(user_id, threading.Lock())

        with lock:
            cached = self._auto_skill_user_cache.get(user_id)
            if cached is not None:
                expires_at, skill_ids, source_root = cached
                if expires_at > time.monotonic() and all(
                    (source_root / canonical_to_disk(skill_id)).is_dir()
                    for skill_id in skill_ids
                ):
                    session_skill_root.mkdir(parents=True, exist_ok=True)
                    for skill_id in skill_ids:
                        disk_name = canonical_to_disk(skill_id)
                        shutil.copytree(
                            source_root / disk_name,
                            session_skill_root / disk_name,
                            dirs_exist_ok=True,
                        )
                    return list(skill_ids)

            installed = self._skill_registry.list_installed_skills(registry_token)
            if not installed or len(installed) >= _AUTO_DOWNLOAD_INSTALLED_SKILL_LIMIT:
                self._auto_skill_user_cache[user_id] = (
                    time.monotonic() + _AUTO_DOWNLOAD_USER_CACHE_TTL_SECONDS,
                    (),
                    session_skill_root,
                )
                return []

            downloaded: list[str] = []
            seen: set[str] = set()
            for item in installed:
                skill_id = self._installed_skill_id(item)
                if not skill_id or skill_id in seen:
                    continue
                seen.add(skill_id)
                try:
                    meta = self._skill_registry.resolve_skill(
                        skill_id,
                        session_skill_root,
                        registry_token=registry_token,
                        installed_only=True,
                    )
                except Exception:
                    logger.warning(
                        "auto-download installed skill failed: session=%s skill=%s",
                        session_id,
                        skill_id,
                        exc_info=True,
                    )
                    continue
                if meta is not None and meta.skill_id:
                    downloaded.append(meta.skill_id)
            self._auto_skill_user_cache[user_id] = (
                time.monotonic() + _AUTO_DOWNLOAD_USER_CACHE_TTL_SECONDS,
                tuple(downloaded),
                session_skill_root,
            )
            return downloaded

    @staticmethod
    def _installed_skill_id(item: dict[str, object]) -> str:
        skill_id = _string_field(item, "skill_id") or _string_field(item, "id")
        if skill_id:
            return skill_id
        nested = item.get("skill")
        if isinstance(nested, dict):
            return _string_field(nested, "skill_id") or _string_field(nested, "id")
        return ""

    async def list_session_skills(self, session_id: str) -> list[dict[str, Any]]:
        session_dir = self._session_manager.sandbox_skill_root(session_id)
        session_skills = self._skill_registry.get_session_skills(session_dir)
        summaries = [self._skill_summary(meta) for meta in session_skills]
        seen = {s.skill_id for s in session_skills}
        for meta in await self._peek_global_skills(session_id):
            if meta.skill_id in seen:
                continue
            summaries.append(self._container_skill_summary(meta))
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
        }

    def reset_skill_test(
        self,
        session_id: str,
        source_session_id: str | None = None,
    ) -> bool:
        session = self.get_session(session_id)
        if session is None:
            return False

        history_dir = self._session_manager.history_dir(session_id)
        skills_dir = self._session_manager.sandbox_skill_root(session_id)

        if history_dir.exists():
            shutil.rmtree(history_dir)
        history_dir.mkdir(parents=True, exist_ok=True)

        if skills_dir.exists():
            shutil.rmtree(skills_dir)
        skills_dir.mkdir(parents=True, exist_ok=True)

        config = self._session_manager.get_session_config(session_id)
        history = self._session_manager.history_store(session_id)
        history.create_header(
            session_id=session_id,
            model=config.model,
            intent=session.intent,
        )
        self._session_manager.index.update_status(session_id, SessionStatus.CREATED)

        if source_session_id is None:
            return True

        source_skill_dir = self._session_manager.sandbox_workspace_for_session(source_session_id) / "skill_data"
        skill_md = source_skill_dir / "SKILL.md"
        if not source_skill_dir.is_dir() or not skill_md.is_file():
            return False

        from .skills import _extract_skill_meta_from_content

        content = skill_md.read_text(encoding="utf-8")
        skill_name, _ = _extract_skill_meta_from_content(content, fallback_name="skill_data")
        skill_id = resolve_skill_id(source_skill_dir, skill_name) or skill_name
        shutil.copytree(
            source_skill_dir,
            skills_dir / canonical_to_disk(skill_id),
            dirs_exist_ok=True,
        )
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
        }

    def _skill_summary(self, meta: SkillMeta) -> dict[str, Any]:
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
            "path": meta.md_path,
            "references": self._extract_skill_references(content),
            "local": meta.local,
        }

    def _skill_detail(self, meta: SkillMeta, content: str) -> dict[str, Any]:
        """Return detailed API skill metadata.

        ``dir_name`` comes from ``_skill_summary`` and is only for display.
        """

        detail = self._skill_summary(meta)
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

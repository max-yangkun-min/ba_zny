"""Skill-related Engine helpers."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
import shutil
from collections.abc import Callable, Iterator
from dataclasses import replace
from pathlib import Path
from typing import TYPE_CHECKING, Any, TypeVar

from .knowledge_base import render_knowledge_bases_context
from .sessions import SessionStatus
from .skills import canonical_to_disk
from .skills.builtin_source import builtin_skill_content
from .skills.registry import _matches_query

if TYPE_CHECKING:
    from .knowledge_base import KnowledgeBaseInfo
    from .skills import SkillMeta

logger = logging.getLogger(__name__)

_T = TypeVar("_T")


class EngineSkillMixin:
    _SKILL_REF_RE = re.compile(r"\[\[([^\]]+)\]\]")

    _active_registry_tokens: dict[str, str]
    _active_kb_scopes: dict[str, list[int]]
    _last_kb_scopes: dict[str, list[int]]
    _kb_citation_counters: dict[str, int]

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

    def _resolve_session_registry_token(self, session_id: str) -> str | None:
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
            # Only restore if we still own the entry (same identity).
            # Protects against overlapping chats clearing each other's token.
            if self._active_registry_tokens.get(session_id) is token:
                if previous is None:
                    self._active_registry_tokens.pop(session_id, None)
                else:
                    self._active_registry_tokens[session_id] = previous

    def _resolve_session_kb_scope(self, session_id: str) -> list[int] | None:
        return self._active_kb_scopes.get(session_id)

    def render_session_knowledge_bases(self, session_id: str) -> str | None:
        """给 ChatOrchestrator 的 knowledge_bases_resolver：当前生效范围的库名 + agent_hint。"""
        kb_ids = self._active_kb_scopes.get(session_id) or self._last_kb_scopes.get(session_id)
        return render_knowledge_bases_context(
            list(kb_ids or []), self._kb_infos.get(session_id)
        )

    @contextlib.contextmanager
    def scoped_knowledge_bases(
        self,
        session_id: str,
        kb_ids: list[int] | None,
        *,
        resume: bool = False,
        infos: dict[int, KnowledgeBaseInfo] | None = None,
    ) -> Iterator[None]:
        """这一轮用户 @ 了哪些知识库：kb_search 不传 kb_ids 时默认限定在这些库里。

        与 `_scoped_registry_token` 同一套生命周期——只在这轮对话运行期间有效，
        退出时按身份归还，避免并发的两轮互相清掉对方的范围。

        `resume=True`（回答 AskUserQuestion 之类的续跑）不算新的一轮：前端不会
        重发 kb_ids，沿用这个会话上一条用户消息 @ 的库；一条不带 kb_ids 的新消息
        才把范围清掉。但如果续跑这次答案里显式又 @ 了别的库（`kb_ids` 非空），
        说明用户主动换了范围，"记住的"范围也要跟着更新成这次的，不能只在这一轮
        生效、下次续跑又悄悄退回更早那次记住的范围——不然下一轮再暂停、且这次
        答案没提任何 @ 时，会静默查错库。

        引用编号计数器（`_kb_citation_counters`）不一样：无论 resume 与否，这里
        每次被调用都对应服务端一次新的 `engine._chat()`、前端一条新的消息/新
        turn_id（resume 续跑也会生成新 turn_id，只是复用同一份 kb 范围），所以
        计数器在这里无条件清零——「同一轮」对编号连续性来说就是"这一次 _chat()
        调用期间"，不跟着 kb 范围的续跑语义走。
        """
        self._kb_citation_counters.pop(session_id, None)
        if infos:
            # 库名 / agent_hint 跟着范围一起记住，供 render_session_knowledge_bases 投影。
            self._kb_infos.setdefault(session_id, {}).update(infos)
        if resume:
            kb_ids = list(kb_ids or self._last_kb_scopes.get(session_id) or [])
            if kb_ids:
                self._last_kb_scopes[session_id] = list(kb_ids)
        elif kb_ids:
            self._last_kb_scopes[session_id] = list(kb_ids)
        else:
            self._last_kb_scopes.pop(session_id, None)
        if not kb_ids:
            yield
            return
        scope = list(kb_ids)
        previous = self._active_kb_scopes.get(session_id)
        self._active_kb_scopes[session_id] = scope
        try:
            yield
        finally:
            if self._active_kb_scopes.get(session_id) is scope:
                if previous is None:
                    self._active_kb_scopes.pop(session_id, None)
                else:
                    self._active_kb_scopes[session_id] = previous

    def allocate_kb_citation_range(self, session_id: str, count: int) -> int:
        """这次 kb_search 调用要用的起始引用编号；分配后立即前移计数器。

        本轮（见 `scoped_knowledge_bases` 的重置时机）内多次 kb_search 调用的
        命中编号连续累加、不重叠、不归零，模型在回答里写的每个 [n] 因此在这
        一轮里全局唯一，前端才能放心把 [n] 渲染成指向确定证据的可交互角标，
        不用再去猜 [n] 到底是哪次调用产出的。
        """
        if count <= 0:
            return self._kb_citation_counters.get(session_id, 0) + 1
        start = self._kb_citation_counters.get(session_id, 0) + 1
        self._kb_citation_counters[session_id] = start + count - 1
        return start

    def search_skills(
        self,
        query: str,
        *,
        top_k: int = 10,
        registry_token: str | None = None,
    ) -> list[Any]:
        """技能补全菜单的搜索源：本地技能和 Blade Hub 各占一半名额。

        本地技能一多就会把 Hub 结果整个挤出 ``top_k``，用户在搜索框里
        永远看不到还没安装的 Hub 技能。这里给本地留一半（至少 1 个）、
        其余让给 Hub；任一侧不够时另一侧补满。
        """
        local_by_id = {meta.skill_id: meta for meta in self._local_skill_candidates()}
        local_matches = [
            meta
            for meta in local_by_id.values()
            if _matches_query(
                query,
                meta.skill_id,
                meta.display_name,
                meta._parsed_name,
                meta.description,
            )
        ]
        # Hub 命中的技能只要本地已经有，就按本地可用标记。判断依据是全部本地
        # 技能而不是这次匹配上的那些：本地那份的描述可能比 Hub 旧，命中 Hub 描述
        # 却没命中本地描述时它不在 local_matches 里，照样不该让智能体去装一个
        # 手边就有的技能。这里保留 Hub 的标题和描述（可能更新），只纠正可用性
        # ——换成丢弃 Hub 那份，用户就会搜不到本地描述没覆盖到的那些词。
        hub_matches = [
            replace(meta, local=True) if meta.skill_id in local_by_id else meta
            for meta in self._skill_registry.search_hub(
                query,
                top_k=top_k,
                registry_token=registry_token,
            )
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
        return [self._skill_search_result(meta) for meta in results]

    def _local_skill_candidates(self) -> list[SkillMeta]:
        """内置技能排在前面，且优先于技能目录里的同名技能。"""
        by_id = {meta.skill_id: meta for meta in self._builtin_skills}
        for meta in self._skill_registry.all_unique():
            by_id.setdefault(meta.skill_id, meta)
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

    async def get_skill_stats(
        self,
        session_id: str,
        *,
        registry_token: str | None = None,
    ) -> dict[str, Any]:
        session_skills = self._skill_registry.get_session_skills(
            self._session_manager.sandbox_skill_root(session_id)
        )
        # 并入进程启动时索引的只读内置 skill，与智能体 <available_skills> 一致；
        # 平台 ID 是保留命名空间，不能被会话下载内容覆盖。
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
        session_dir = self._session_manager.sandbox_skill_root(session_id)
        session_skills = self._skill_registry.get_session_skills(session_dir)
        summaries = [self._container_skill_summary(meta) for meta in self._builtin_skills]
        seen = {meta.skill_id for meta in self._builtin_skills}
        summaries.extend(
            self._skill_summary(meta)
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
        }

    def reset_skill_test(
        self,
        session_id: str,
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
        self._skill_registry.invalidate_session_skills(skills_dir)

        config = self._session_manager.get_session_config(session_id)
        history = self._session_manager.history_store(session_id)
        history.create_header(
            session_id=session_id,
            model=config.model,
            intent=session.intent,
        )
        self._session_manager.index.update_status(session_id, SessionStatus.CREATED)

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
            # 本地技能天然可用；Hub 结果按 Hub 报的安装状态。前端据此决定是
            # 直接使用，还是先让智能体 install / use。
            "installed": True if meta.local else bool(meta.installed),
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

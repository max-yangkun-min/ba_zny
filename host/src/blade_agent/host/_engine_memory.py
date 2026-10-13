"""Memory extraction helpers for Engine."""

from __future__ import annotations

import logging
import asyncio
from typing import Any

from blade_agent.core.runtime.types import LLMRequestConfig

from .eval_headers import build_eval_headers
from .memory import (
    DEFAULT_MEMORY_REVIEW_IDLE_SECONDS,
    MemoryManagerAgent,
    MemoryManagerContext,
    dedupe_memories,
    extract_memories,
    should_start_memory_review,
)
from .solutions import build_biz_role_owner

logger = logging.getLogger(__name__)


class EngineMemoryMixin:
    def _memory_review_scope(
        self,
        session_id: str,
        pending: dict[str, Any] | None = None,
    ) -> tuple[str, str]:
        candidate = pending or self._pending_memory_extractions.get(session_id) or {}
        user_id = candidate.get("user_id")
        if not isinstance(user_id, str) or not user_id:
            session = self.get_session(session_id)
            user_id = session.user_id if session is not None else None
        if isinstance(user_id, str) and user_id:
            return ("user", user_id)
        return ("session", session_id)

    def _pending_memory_sessions(self, scope: tuple[str, str]) -> list[str]:
        return [
            session_id
            for session_id, pending in self._pending_memory_extractions.items()
            if self._memory_review_scope(session_id, pending) == scope
        ]

    def take_pending_memory_extraction(self, session_id: str) -> dict[str, Any] | None:
        pending = self._pending_memory_extractions.get(session_id)
        if pending is None:
            return None
        decision = should_start_memory_review(
            pending,
            has_running_chat=self._has_running_chat(session_id),
            has_pending_background_task=self._has_pending_background_wakeup(session_id),
        )
        if not decision.should_review:
            logger.debug(
                "memory review not ready for session %s: %s",
                session_id,
                decision.reason,
            )
            return None
        return self._pending_memory_extractions.pop(session_id, None)

    def _has_pending_background_wakeup(self, session_id: str) -> bool:
        task = self._background_wakeup_tasks.get(session_id)
        return task is not None and not task.done()

    def _schedule_pending_memory_review(self, session_id: str) -> None:
        scope = self._memory_review_scope(session_id)
        existing = self._memory_review_tasks.get(scope)
        if existing is not None and not existing.done():
            return

        async def _review_periodically() -> None:
            try:
                while self._pending_memory_sessions(scope):
                    await self._memory_review_sleep(DEFAULT_MEMORY_REVIEW_IDLE_SECONDS)
                    for pending_session_id in self._pending_memory_sessions(scope):
                        pending = self.take_pending_memory_extraction(pending_session_id)
                        if pending is None:
                            continue
                        try:
                            await self.finalize_pending_memory_extraction(
                                pending_session_id,
                                pending,
                            )
                        except Exception:
                            logger.exception(
                                "scheduled memory review failed for session %s",
                                pending_session_id,
                            )
            finally:
                current = self._memory_review_tasks.get(scope)
                if current is task_ref:
                    self._memory_review_tasks.pop(scope, None)

        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        task_ref = loop.create_task(
            _review_periodically(),
            name=f"memory-review:{scope[0]}:{scope[1]}",
        )
        self._memory_review_tasks[scope] = task_ref

    async def finalize_pending_memory_extraction(
        self,
        session_id: str,
        pending: dict[str, Any] | None,
    ) -> None:
        if not pending or self._memory_store is None:
            return
        session = self.get_session(session_id)
        if session is not None and not getattr(session, "memory_enabled", True):
            return

        if self._memory_service is not None:
            skill_name = pending.get("skill_name")
            skill_names = (
                (skill_name,)
                if isinstance(skill_name, str) and skill_name and skill_name != "__MULTI__"
                else ()
            )
            solution_id = pending.get("solution_id")
            biz_role_id = pending.get("biz_role_id")
            biz_role_owner = build_biz_role_owner(solution_id, biz_role_id)
            manager = MemoryManagerAgent(
                llm=await asyncio.to_thread(self._get_session_llm, session_id),
                service=self._memory_service,
                store=self._memory_store,
                config=LLMRequestConfig(
                    extra_headers=build_eval_headers(
                        session_id,
                        call_role="meta:memory",
                        user_id=pending.get("user_id"),
                    )
                ),
            )
            await manager.run(
                MemoryManagerContext(
                    session_id=session_id,
                    user_id=pending.get("user_id"),
                    biz_role_owner=biz_role_owner,
                    skill_names=skill_names,
                    messages=tuple(pending.get("messages") or ()),
                )
            )
            return

        try:
            memories = await extract_memories(
                self._profile,
                pending["messages"],
                llm_client=await asyncio.to_thread(self._get_session_llm, session_id),
                trace_context=pending.get("trace_context"),
            )
        except Exception:
            logger.exception("memory extraction failed for session %s", session_id)
            return

        user_id = pending.get("user_id")
        skill_name = pending.get("skill_name")
        by_type: dict[str, list[dict[str, str]]] = {}
        for memory in memories:
            by_type.setdefault(memory["type"], []).append(memory)

        for mem_type, new_batch in by_type.items():
            candidates = self._memory_store.find_dedupe_candidates(
                user_id=user_id,
                skill_name=skill_name,
                type=mem_type,
            )
            dedupe_results: list[dict[str, Any]] = []
            if candidates:
                try:
                    dedupe_results = await dedupe_memories(
                        self._profile,
                        new_batch,
                        candidates,
                        llm_client=await asyncio.to_thread(self._get_session_llm, session_id),
                        trace_context=pending.get("trace_context"),
                    )
                except Exception:
                    logger.warning("[Memory:去重] 去重失败，回退为直接写入", exc_info=True)

            dedupe_map = {result["new_index"]: result for result in dedupe_results}
            valid_ids = {candidate["id"] for candidate in candidates}
            updated_ids: set[int] = set()

            for index, memory in enumerate(new_batch):
                dedupe_result = dedupe_map.get(index)
                if (
                    dedupe_result
                    and dedupe_result["duplicate"]
                    and dedupe_result["match_id"] in valid_ids
                    and dedupe_result["match_id"] not in updated_ids
                ):
                    ok = self._memory_store.update_content(
                        dedupe_result["match_id"],
                        dedupe_result["merged_content"],
                    )
                    if ok:
                        updated_ids.add(dedupe_result["match_id"])
                        continue
                    self._memory_store.add(
                        type=memory["type"],
                        content=dedupe_result["merged_content"],
                        source_session=session_id,
                        user_id=user_id,
                        skill_name=skill_name,
                    )
                    continue

                self._memory_store.add(
                    type=memory["type"],
                    content=memory["content"],
                    source_session=session_id,
                    user_id=user_id,
                    skill_name=skill_name,
                )

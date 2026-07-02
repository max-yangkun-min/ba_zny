"""Memory extraction helpers for Engine."""

from __future__ import annotations

import logging
import asyncio
from typing import Any

from .memory import (
    DEFAULT_MEMORY_REVIEW_IDLE_SECONDS,
    MemoryManagerAgent,
    MemoryManagerContext,
    dedupe_memories,
    extract_memories,
    should_start_memory_review,
)

logger = logging.getLogger(__name__)


class EngineMemoryMixin:
    def take_pending_memory_extraction(
        self,
        session_id: str,
        *,
        force: bool = False,
    ) -> dict[str, Any] | None:
        pending = self._pending_memory_extractions.get(session_id)
        if pending is None:
            return None
        if not force:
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
        task = self._memory_review_tasks.pop(session_id, None)
        if task is not None and not task.done():
            task.cancel()

        async def _review_later() -> None:
            try:
                await self._memory_review_sleep(DEFAULT_MEMORY_REVIEW_IDLE_SECONDS)
                pending = self.take_pending_memory_extraction(session_id)
                if pending is None:
                    return
                await self.finalize_pending_memory_extraction(session_id, pending)
            except Exception:
                logger.exception("scheduled memory review failed for session %s", session_id)
            finally:
                current = self._memory_review_tasks.get(session_id)
                if current is task_ref:
                    self._memory_review_tasks.pop(session_id, None)

        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        task_ref = loop.create_task(_review_later(), name=f"memory-review:{session_id}")
        self._memory_review_tasks[session_id] = task_ref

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
            biz_role_owner = (
                f"solution:{solution_id}/biz_role:{biz_role_id}"
                if solution_id and biz_role_id
                else None
            )
            manager = MemoryManagerAgent(
                llm=self._get_session_llm(session_id),
                service=self._memory_service,
                store=self._memory_store,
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
                llm_client=self._get_session_llm(session_id),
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
                        llm_client=self._get_session_llm(session_id),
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

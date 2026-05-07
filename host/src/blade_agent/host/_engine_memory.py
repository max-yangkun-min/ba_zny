"""Memory extraction helpers for Engine."""

from __future__ import annotations

import logging
from typing import Any

from .memory import dedupe_memories, extract_memories

logger = logging.getLogger(__name__)


class EngineMemoryMixin:
    def take_pending_memory_extraction(self, session_id: str) -> dict[str, Any] | None:
        return self._pending_memory_extractions.pop(session_id, None)

    async def finalize_pending_memory_extraction(
        self,
        session_id: str,
        pending: dict[str, Any] | None,
    ) -> None:
        if not pending or self._memory_store is None:
            return

        try:
            memories = await extract_memories(
                self._profile,
                pending["messages"],
                llm_client=self._llm,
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
                        llm_client=self._llm,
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

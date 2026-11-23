"""Compute restartable run finalization without writing history or business rows.

The authenticated query stages results for the Go Finalizer to commit.
Caller disconnect cancels model generation without committing partial effects.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import logging
from typing import Any, cast

from fastapi import Request

from blade_agent.host.llm.errors import classify_finalization_llm_error
from blade_agent.host._async_io import run_sync_cancellation_safe
from blade_agent.core.protocols.history import HistoryStore
from blade_agent.core.runtime.types import LLMRequestConfig
from blade_agent.host._engine_helpers import (
    _latest_root_exchange_ids,
    _memory_visible_message,
    generate_conversation_followup,
    generate_session_title,
)
from blade_agent.host.eval_headers import build_eval_headers
from blade_agent.host.memory import (
    MemoryManagerAgent, MemoryManagerContext, is_low_value_session,
    extract_memories, dedupe_memories, should_start_memory_review,
)
from blade_agent.host.memory import has_explicit_memory_request
from blade_agent.host.memory.manager import _decode_tool_call
from blade_agent.host.memory.service import MemoryService
from blade_agent.host.sessions.context import ContextBuilder
from blade_agent.host.solutions import build_biz_role_owner


class MemoryReviewNotReady(RuntimeError):
    """Keep the durable memory task until the existing idle policy permits it."""


# Match the Go finalization client's existing ten-minute request budget.
FINALIZATION_TIMEOUT_SECONDS = 600


class _Snapshot:
    def __init__(self, entries: list[dict[str, Any]]) -> None:
        self._entries = entries

    def entries(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        return self._entries

    def deprecated_ids(self, *, branch_tip: str | None = None) -> frozenset[str]:
        ids: set[str] = set()
        for entry in self._entries:
            if entry.get("kind") == "mark_deprecated":
                ids.update(entry.get("entry_ids") or ())
            elif entry.get("kind") == "restore_deprecated":
                ids.difference_update(entry.get("entry_ids") or ())
        return frozenset(ids)


class _StagedMemory:
    """Use the existing manager's decisions and validation, stage its writes."""
    def __init__(self) -> None:
        self.operations: list[dict[str, Any]] = []

    def _add(self, action: str, kwargs: dict[str, Any]) -> int:
        self.operations.append({"action": action, **kwargs})
        return -len(self.operations)

    def add_memory(self, **kwargs: Any) -> int:
        return self._add("add", kwargs)

    def replace_memory(self, **kwargs: Any) -> int:
        return self._add("replace", kwargs)

    def add_skill_comment(self, **kwargs: Any) -> int:
        return self._add("skill_comment", kwargs)


class _MemoryQueryLLM:
    """Preload manager searches in a thread before its synchronous tool dispatch."""
    def __init__(self, llm: Any, context: MemoryManagerContext) -> None:
        self.llm, self.context = llm, context
        self.manager: _MemoryManager | None = None

    async def complete(self, *args: Any, **kwargs: Any) -> Any:
        response = await self.llm.complete(*args, **kwargs)
        assert self.manager is not None
        self.manager.searches.clear()
        for call in response.get("tool_calls") or ():
            name, params = _decode_tool_call(call)
            if name != "search_memory":
                continue
            try:
                payload = await asyncio.to_thread(
                    MemoryManagerAgent._search, self.manager, params, self.context, set()
                )
            except Exception as error:
                payload = {"ok": False, "error": str(error)}
            self.manager.searches[json.dumps(params, sort_keys=True)] = payload
        return response


class _MemoryManager(MemoryManagerAgent):
    def __init__(self, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.searches: dict[str, dict[str, Any]] = {}
        self.staged = kwargs["service"]

    def overlay(self, payload: dict[str, Any], params: dict[str, Any]) -> dict[str, Any]:
        if not payload.get("ok"):
            return payload
        items = {item["memory_id"]: item for item in payload.get("items", ())}
        for index, op in enumerate(self.staged.operations, 1):
            if op["action"] == "replace":
                if params.get("include_disabled") and op["target_memory_id"] in items:
                    items[op["target_memory_id"]] = {**items[op["target_memory_id"]], "disabled": True}
                else:
                    items.pop(op["target_memory_id"], None)
            record_type = "skill_comment" if op["action"] == "skill_comment" else "memory"
            scope = "skill_comment" if record_type == "skill_comment" else op["scope"]
            owner = op.get("skill_name") if record_type == "skill_comment" else op["owner"]
            if (record_type, scope, owner) == ((params.get("record_type") or "memory"), params.get("scope"), params.get("owner")):
                items = {-index: {"memory_id": -index, "record_type": record_type,
                                 "scope": scope, "owner": owner, "topic": op.get("topic"),
                                 "content": op["content"], "disabled": False}, **items}
        candidates = list(items.values())
        query, topic = str(params.get("query") or "").lower(), params.get("topic")
        matching = [item for item in candidates if (not query or query in item["content"].lower())
                    and (not topic or topic == item.get("topic"))]
        payload = dict(payload)
        payload["items"] = (matching or candidates)[:int(params.get("limit") or 8)]
        return payload

    def _search(self, args: dict[str, Any], context: MemoryManagerContext,
                candidate_ids: set[int]) -> dict[str, Any]:
        payload = self.overlay(self.searches[json.dumps(args, sort_keys=True)], args)
        candidate_ids.update(int(item["memory_id"]) for item in payload.get("items", ()))
        return payload


async def generate_finalization(engine: Any, job: dict[str, Any]) -> dict[str, Any]:
    sid = job["session_id"]
    session = await asyncio.to_thread(engine.get_session, sid)
    if session is None:
        return {}
    entries = job["entries"]
    boundary = job.get("import_boundary_log_seq", 0)

    def memory_message_with_source(entry: dict[str, Any]) -> dict[str, Any]:
        message = _memory_visible_message(entry["message"])
        if boundary:
            if entry.get("log_seq", 0) <= boundary:
                source = "导入前历史"
            elif entry.get("kind") == "compaction":
                source = "可能混合导入与当前内容的压缩摘要"
            else:
                source = "当前会话新增"
            message["history_source"] = source
        return message

    # Memory must not expand history already folded by compaction or tool archives.
    messages = await asyncio.to_thread(lambda: [
        memory_message_with_source(entry)
        for entry in ContextBuilder(cast(HistoryStore, _Snapshot(entries))).build_llm_context_entries()
        if isinstance(entry.get("message"), dict)
    ])
    result: dict[str, Any] = {"records": [], "data": {}}
    end = job["run_end"]
    user_id, assistant_id = await asyncio.to_thread(_latest_root_exchange_ids, entries)
    if job.get("task") != "memory" and end["status"] == "completed" and user_id and assistant_id:
        frozen_spec = job.get("run_spec") or {}
        config = LLMRequestConfig(
            model=end.get("model") or None,
            enable_thinking=frozen_spec.get("thinking_override"),
            reasoning_level=frozen_spec.get("reasoning_level_override"),
        )
        llm = await asyncio.to_thread(engine._get_session_llm, sid, config.model)
        conversation = await asyncio.to_thread(
            ContextBuilder(cast(HistoryStore, _Snapshot(entries))).build_llm_context
        )
        project = await asyncio.to_thread(_unnamed_project, session, sid)
        kwargs: dict[str, Any] = {}
        if project is not None:
            kwargs["needs_project_title"] = True
        followup = await generate_conversation_followup(
            llm, conversation, llm_config=config, **kwargs
        )
        if project is not None and followup.get("project_title"):
            result["data"].update(project_id=project.id, project_title=followup["project_title"])
        data = {key: followup[key] for key in (
            "recaption", "suggestions", "final_artifacts", "feedback_eligible"
        ) if key in followup}
        valid_followup = bool(data.get("recaption") or data.get("suggestions")
                              or data.get("final_artifacts") or data.get("feedback_eligible"))
        if valid_followup:
            data.update(console_cwd=end.get("workspace_cwd", job.get("run_spec", {}).get("cwd", "")))
            data.update(assistant_entry_id=assistant_id, feedback_scope="latest_result")
            result["records"].append({"kind": "post_chat_followup", "loop_name": "root", "data": data})
            result["data"]["user_entry_id"] = user_id
            result["data"]["assistant_entry_id"] = assistant_id
            result["data"]["feedback_eligible"] = followup.get("feedback_eligible") is True
    if engine._memory_store is None or not session.memory_enabled or await asyncio.to_thread(is_low_value_session, messages):
        return result
    def has_explicit_request() -> bool:
        return has_explicit_memory_request([
            _memory_visible_message(entry["message"]) for entry in entries
            if isinstance(entry.get("message"), dict)
            and entry.get("log_seq", 0) > job.get("run_start_log_seq", 0)
        ])

    if job.get("task") != "memory":
        result["next_task"] = "memory"
        if await asyncio.to_thread(has_explicit_request):
            result["immediate_memory"] = True
        return result

    def memory_decision():
        pending = {"messages": messages, "last_user_message_at": end.get("timestamp"),
                   "force_review": has_explicit_request()}
        return should_start_memory_review(pending)

    decision = await asyncio.to_thread(memory_decision)
    if not decision.should_review:
        raise MemoryReviewNotReady(decision.reason)
    llm = await asyncio.to_thread(engine._get_session_llm, sid)
    if engine._memory_service is not None:
        context = MemoryManagerContext(
            session_id=sid, user_id=session.user_id,
            biz_role_owner=build_biz_role_owner(session.solution_id, session.biz_role_id),
            skill_names=(), messages=tuple(messages),
        )
        staged = _StagedMemory()
        query_llm = _MemoryQueryLLM(llm, context)
        manager = _MemoryManager(
            llm=query_llm, service=cast(MemoryService, staged), store=engine._memory_store,
            config=LLMRequestConfig(extra_headers=build_eval_headers(
                sid, call_role="meta:memory", user_id=session.user_id)),
        )
        query_llm.manager = manager
        await manager.run(context)
        result["data"]["memory_operations"] = staged.operations
    else:
        operations: list[dict[str, Any]] = []
        extracted = await extract_memories(engine._profile, messages, llm_client=llm)
        by_type: dict[str, list[dict[str, str]]] = {}
        for item in extracted:
            by_type.setdefault(item["type"], []).append(item)
        for memory_type, batch in by_type.items():
            candidates = await asyncio.to_thread(engine._memory_store.find_dedupe_candidates,
                user_id=session.user_id, skill_name=None, type=memory_type)
            matches = await dedupe_memories(engine._profile, batch, candidates, llm_client=llm) if candidates else []
            mapping = {item["new_index"]: item for item in matches}
            ids = {item["id"] for item in candidates}
            updated: set[int] = set()
            for index, item in enumerate(batch):
                match = mapping.get(index)
                op = {"action": "legacy_add", "type": item["type"], "content": item["content"],
                      "source_session": sid, "user_id": session.user_id}
                if match and match["duplicate"] and match["match_id"] in ids and match["match_id"] not in updated:
                    op.update(legacy_id=match["match_id"], content=match["merged_content"])
                    updated.add(match["match_id"])
                operations.append(op)
        result["data"]["memory_operations"] = operations
    return result


def _unnamed_project(session: Any, sid: str) -> Any:
    if session.solution_id != "app-dev":
        return None
    from .deps import get_agent_board_store_optional
    store = get_agent_board_store_optional()
    project = store.get_by_session(sid) if store is not None else None
    return project if project is not None and not project.name else None


async def drain_memory_indexes(db: Any, service: Any) -> int:
    """Canonical memory IDs are stable; vector progress is separate from run progress.

    mem0 search only accepts IDs referenced by canonical rows, so a vector add
    followed by SQL rollback leaves an invisible orphan rather than a second
    user-visible memory. The external orphan-cleanup failure window needs its
    own storage fault exercise before S1. Old-vector deletion has durable
    cleanup progress and starts only after the new index mapping commits.
    """
    from .runner_lifecycle import require_primary_worker
    import sqlalchemy as sa
    require_primary_worker()

    def drain() -> int:
        count = 0
        pending = sa.text("SELECT payload FROM session_memory_index_pending WHERE memory_id=:id")
        lock_pending = sa.text(pending.text + " FOR UPDATE") if db.dialect.name == "postgresql" else pending
        memory_row = sa.text("SELECT mem0_id,disabled FROM memories WHERE id=:id")
        delete_pending = sa.text(
            "DELETE FROM session_memory_index_pending WHERE memory_id=:id AND payload=:payload"
        )
        with db.connect() as conn:
            ids = conn.execute(sa.text("SELECT memory_id FROM session_memory_index_pending")).scalars().all()
        for memory_id in ids:
            params = {"id": memory_id}
            with db.connect() as conn:
                payload = conn.execute(pending, params).scalar_one_or_none()
                if payload is None:
                    continue
                op = json.loads(payload)
                row = conn.execute(memory_row, params).first() if "delete_mem0_id" not in op else None

            if "delete_mem0_id" not in op:
                mem0_id = None
                if row is not None and not row.disabled and not row.mem0_id:
                    mem0_id = service.index_memory(**{key: op.get(key) for key in (
                        "type", "content", "source_session", "user_id", "scope", "owner", "topic"
                    )})
                orphan_id = mem0_id
                with db.begin() as conn:
                    current = conn.execute(lock_pending, params).scalar_one_or_none()
                    if current == payload:
                        if mem0_id:
                            indexed = conn.execute(sa.text(
                                "UPDATE memories SET mem0_id=:mid "
                                "WHERE id=:id AND NOT disabled AND (mem0_id IS NULL OR mem0_id='') RETURNING id"
                            ), {**params, "mid": mem0_id}).first()
                            if indexed is not None:
                                orphan_id = None
                        old = op.get("target_mem0_id")
                        if not old and op.get("target_memory_id") is not None:
                            old = conn.execute(
                                sa.text("SELECT mem0_id FROM memories WHERE id=:id"),
                                {"id": op["target_memory_id"]},
                            ).scalar_one_or_none()
                        if old:
                            next_payload = json.dumps({"delete_mem0_id": old})
                            conn.execute(sa.text(
                                "UPDATE session_memory_index_pending SET payload=:next_payload "
                                "WHERE memory_id=:id AND payload=:payload"
                            ), {**params, "payload": payload, "next_payload": next_payload})
                        else:
                            conn.execute(delete_pending, {**params, "payload": payload})
                            count += 1
                    else:
                        old = None
                if orphan_id:
                    service.delete_memory_index(orphan_id)
                if not old:
                    continue
                payload = next_payload
            else:
                old = op["delete_mem0_id"]
            service.delete_memory_index(old)
            with db.begin() as conn:
                conn.execute(delete_pending, {**params, "payload": payload})
            count += 1
        return count
    return await run_sync_cancellation_safe(drain)


logger = logging.getLogger(__name__)


async def _generate_title(engine: Any, sid: str, model: str, prompt: str) -> dict[str, Any]:
    try:
        llm = await asyncio.to_thread(engine._get_session_llm, sid, model)
        title = await generate_session_title(llm, prompt, LLMRequestConfig(model=model))
    except Exception as error:
        logger.debug("Session title request failed: session_id=%s error=%s", sid, type(error).__name__)
        return {}
    return {"title": title} if title else {}


def create_finalization_router() -> Any:
    """Authenticated finalization service, independent from ordinary query timeouts."""
    from fastapi import APIRouter, Depends, HTTPException
    from . import deps, service_auth
    router = APIRouter(prefix="/internal/runner", include_in_schema=False,
                       dependencies=[Depends(service_auth.require_service_auth)])

    @router.post("/finalization/generate")
    async def generate(payload: dict[str, Any], request: Request) -> dict[str, Any]:
        if payload.get("task") == "session_title":
            sid, run_id, model, prompt = (payload.get(key) for key in ("session_id", "run_id", "model", "prompt"))
            if not all(isinstance(value, str) and value.strip() for value in (sid, run_id, model, prompt)):
                raise HTTPException(422, "Invalid session title source")
            return await _until_disconnect(request, _generate_title(deps.get_engine(), sid, model, prompt.strip()[:4000]))
        if (not payload.get("session_id") or not payload.get("run_id")
                or payload.get("run_end", {}).get("run_id") != payload["run_id"]
                or payload.get("task", "") not in {"", "followup", "memory"}):
            raise HTTPException(422, "Invalid finalization source")
        try:
            return await _until_disconnect(request, generate_finalization(deps.get_engine(), payload))
        except MemoryReviewNotReady as error:
            raise HTTPException(409, str(error)) from error
        except Exception as error:
            classified = classify_finalization_llm_error(error)
            if classified is None:
                raise
            category, retryable = classified
            logger.warning(
                "Finalization LLM failure classified: session_id=%s run_id=%s task=%s category=%s retryable=%s",
                payload.get("session_id"),
                payload.get("run_id"),
                payload.get("task") or "followup",
                category,
                retryable,
            )
            # A controlled response avoids an ASGI traceback on every attempt.
            raise HTTPException(503, {"category": category, "retryable": retryable}) from None
    return router


async def _until_disconnect(request: Any, generation: Any) -> dict[str, Any]:
    """ASGI handlers are not automatically cancelled when their HTTP peer exits."""
    async def disconnected() -> None:
        # FastAPI has consumed the body. Waiting for the actual ASGI message
        # detects disconnects through BaseHTTPMiddleware without polling its
        # cancellation-swallowing is_disconnected(). Stop when work completes.
        while not work.done():
            if (await request.receive())["type"] == "http.disconnect":
                return

    work = asyncio.create_task(generation)
    watch = asyncio.create_task(disconnected())
    try:
        done, _ = await asyncio.wait(
            (work, watch), return_when=asyncio.FIRST_COMPLETED,
            timeout=FINALIZATION_TIMEOUT_SECONDS,
        )
        if work in done:
            return await work
        if watch in done:
            await watch
        work.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await work
        from fastapi import HTTPException
        if not done:
            raise HTTPException(504, "Finalization generation timed out")
        raise HTTPException(499, "Finalization caller disconnected")
    finally:
        work.cancel()
        watch.cancel()
        await asyncio.gather(work, watch, return_exceptions=True)

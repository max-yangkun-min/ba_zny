"""Server transport injected into the host's public chat facade."""
from __future__ import annotations

from dataclasses import replace
from pathlib import Path
import json
import uuid
from typing import Any

import httpx

from blade_agent.host._engine_helpers import extract_message_text
from blade_agent.host.runner_port import RunnerRequest, RunResult, RunState, RunTicket, RunDeliveryRejected, RunBusyError, UNSET

from .runner_client import RunnerInternalClient
from .runner_dispatch import ChatInput, observe_compaction_end, observe_run_end, observe_run_start, stop_run, submit_run, wait_run_end, _ADD_COMMAND


class RunnerAdapter:
    def __init__(self, engine: Any, redis: Any, client: RunnerInternalClient, db: Any) -> None:
        self.engine, self.redis, self.client, self.db = engine, redis, client, db

    async def background(self, operation: str, payload: dict[str, Any]) -> dict[str, Any]:
        try:
            return await self.client.request("background/" + operation, payload, timeout=None if operation in {"stop", "stop-all"} else 30)
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code == 404:
                return {"ok": False, "reason": "not_found"}
            raise

    @property
    def owned_runs(self):
        from .runner_lifecycle import get_owned_run_settlements
        return get_owned_run_settlements(self)

    def history_path(self, session_id: str) -> Path:
        return self.engine.session_manager.history_dir(session_id) / "session.jsonl"

    async def submit(self, request: RunnerRequest, *, owner: str | None = None) -> RunTicket:
        return await self._submit(request, owner=owner)

    async def _submit(self, request: RunnerRequest, *, owner: str | None = None,
                      expected_admission_log_seq: int | None = None) -> RunTicket:
        data = ChatInput.model_validate(request.input)
        state = await self.state(request.session_id, branch_tip=data.branch_tip, include_pending=True)
        finishing = (data.start_reason != "manual-compaction"
                     and state.status in {"completed", "failed", "interrupted"})
        if state.running or state.maintenance_run_id or (state.busy and not finishing):
            raise RunBusyError(RunTicket(request.session_id, request.run_id or ""))
        if state.pending_child_question is not None and data.start_reason != "ask-user-resume":
            answer_source = data.display_message if data.display_message is not None else data.message
            answer_text = extract_message_text(answer_source).strip() if answer_source is not None else ""
            if not answer_text:
                raise ValueError("请先回答子智能体等待确认的问题")
            return await self.answer(request, {
                "tool_call_id": state.pending_child_question["tool_call_id"],
                "custom": {"0": answer_text}, "answer": answer_text,
            }, owner=owner)
        admission_version = (state.admission_log_seq if expected_admission_log_seq is None
                             else expected_admission_log_seq)
        if owner is not None:
            from .runner_lifecycle import submit_waited_run
            return await submit_waited_run(
                self.db, self.engine, self.redis, session_id=request.session_id,
                user_id=request.user_id, owner=owner, input=data,
                runtime_env=request.runtime_env, run_id=request.run_id,
                registry_token=request.registry_bearer, expected_admission_log_seq=admission_version,
                not_delivered=self.owned_runs.confirm_not_delivered,
                delivery_started=self.owned_runs.delivery_started,
            )
        return await submit_run(
            self.engine, self.redis, session_id=request.session_id, user_id=request.user_id,
            input=data, runtime_env=request.runtime_env, run_id=request.run_id,
            registry_token=request.registry_bearer, expected_admission_log_seq=admission_version,
        )

    async def observe_start(self, ticket: RunTicket) -> RunState | RunResult:
        return await observe_run_start(ticket, self.history_path(ticket.session_id))

    async def observe_end(self, ticket: RunTicket, *, timeout: float | None = None) -> RunResult:
        return await observe_run_end(ticket, self.history_path(ticket.session_id), timeout=timeout)

    async def wait_end(self, ticket: RunTicket, *, timeout: float | None = None) -> RunResult:
        return await wait_run_end(self.redis, ticket, self.history_path(ticket.session_id), timeout=timeout)

    async def answer(self, request: RunnerRequest, answer: dict[str, Any], *, owner: str | None = None) -> RunTicket:
        payload: dict[str, Any] = {
            "session_id": request.session_id, "user_id": request.user_id,
            "answer": answer, "run_id": request.run_id or "",
            "resume_on_restart": owner is None,
        }
        received_at = request.input.get("received_at")
        time_zone = request.input.get("time_zone")
        if isinstance(received_at, str) and received_at.strip():
            payload["received_at"] = received_at.strip()
        if isinstance(time_zone, str) and time_zone.strip():
            payload["time_zone"] = time_zone.strip()
        result = await self.client.request("answer", payload)
        if request.run_id and result["run_id"] != request.run_id:
            from fastapi import HTTPException
            raise HTTPException(409, "该问题已处理，请刷新对话后继续")
        data = dict(request.input)
        data["start_reason"] = "ask-user-resume"
        data["branch_tip"] = result["branch_tip"]
        if isinstance(result.get("received_at"), str) and result["received_at"]:
            data["received_at"] = result["received_at"]
        if isinstance(result.get("time_zone"), str) and result["time_zone"]:
            data["time_zone"] = result["time_zone"]
        return await self._submit(replace(request, input=data, run_id=result["run_id"]), owner=owner,
                                  expected_admission_log_seq=int(result["admission_log_seq"]))

    async def state(self, session_id: str, *, branch_tip: str | None = None, include_pending: bool = False) -> RunState:
        payload: dict[str, Any] = {"session_id": session_id}
        if branch_tip is not None:
            payload["branch_tip"] = branch_tip
        if include_pending:
            payload["include_pending"] = True
        result = await self.client.request("state", payload)
        return RunState(session_id, str(result.get("run_id") or ""),
                        str(result.get("status") or "created"), int(result.get("log_seq") or 0),
                        str(result.get("maintenance_run_id") or ""), bool(result.get("busy")),
                        int(result.get("admission_log_seq") or 0),
                        result.get("pending_child_question"))

    async def stop(self, ticket: RunTicket) -> None:
        owned = getattr(self, "_owned_run_settlements", None)
        if owned is not None and ticket in owned.not_delivered:
            return
        await stop_run(self.redis, ticket)

    async def append_input(self, ticket: RunTicket, message: Any, *, command_id: str | None = None, topic_asset_refs: Any = UNSET) -> None:
        payload: dict[str, Any] = {"run_id": ticket.run_id, "message": message}
        if topic_asset_refs is not UNSET:
            raise ValueError("工作空间资产引用必须作为新消息发送，不能改为立即补充")
        command = {"id": command_id or uuid.uuid4().hex, "kind": "AppendInput", "payload": payload}
        accepted = await self.redis.eval(_ADD_COMMAND, 1, f"sess:{{{ticket.session_id}}}:cmd", json.dumps(command, ensure_ascii=False))
        if accepted is None:
            raise RunDeliveryRejected(ticket)

    async def maintain_session(self, session_id: str, operation: str, payload: dict[str, Any]) -> dict[str, Any]:
        try:
            return await self.client.request("history/" + operation, {"session_id": session_id, **payload}, timeout=None)
        except httpx.HTTPStatusError as error:
            if operation == "delete" and payload.get("storage_cleanup") and error.response.status_code == 409:
                from fastapi import HTTPException
                raise HTTPException(409, error.response.json()["detail"]) from error
            if operation != "checkpoint":
                raise
            from fastapi import HTTPException
            reasons = {
                400: "回溯位置不存在或参数无效",
                404: "找不到会话或回溯位置",
                409: "会话正在执行其他操作，请稍后重试",
                422: "回溯参数无效",
                503: "回溯服务暂时不可用，请稍后重试",
                504: "回溯操作超时，请刷新会话后重试",
            }
            status = error.response.status_code
            if status not in reasons:
                status = 500
            raise HTTPException(status, reasons.get(status, "回溯操作失败，请刷新会话后重试")) from error

    async def observe_compaction(self, ticket: RunTicket) -> dict[str, Any]:
        return await observe_compaction_end(ticket, self.history_path(ticket.session_id))

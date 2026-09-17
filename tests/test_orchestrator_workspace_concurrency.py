"""Regression for project conversations silently waiting behind another run."""

from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from blade_agent.core.runtime.types import AgentLoopResult
from blade_agent.host.orchestrator import (
    ChatOrchestrator,
    ChatRequest,
    WorkspaceRuntimeContext,
)
from blade_agent.host.sessions import SessionManager
from blade_agent.host.solutions import SolutionRegistry
from test_orchestrator_chat import (
    _RecordingPromptBuilder,
    _RecordingToolRegistry,
    _StubLLM,
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "binding", ["sandbox", "daemon:desktop"], ids=["sandbox", "daemon"]
)
async def test_same_workspace_chats_enter_loop_before_first_finishes(
    tmp_path: Path, monkeypatch, binding
):
    manager = SessionManager(tmp_path / "sessions")
    for sid in ("first", "second"):
        manager.create_session(sid, "并行协作")
    shared = tmp_path / "project"
    shared.mkdir()
    entered = {sid: asyncio.Event() for sid in ("first", "second")}
    release = asyncio.Event()

    async def loop(**kwargs):
        entered[kwargs["context"].session_id].set()
        await release.wait()
        return AgentLoopResult(output="ok", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", loop)
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        solution_registry=SolutionRegistry.scan_builtin(),
        session_manager=manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        workspace_context_resolver=lambda _: WorkspaceRuntimeContext(
            host_path=shared,
            tool_cwd=str(shared),
            lease_binding=binding,
            validate_host_path=True,
        ),
    )
    tasks = []
    try:
        tasks.append(
            asyncio.create_task(
                orchestrator.chat(ChatRequest(session_id="first", message="first"))
            )
        )
        await asyncio.wait_for(entered["first"].wait(), timeout=5)
        tasks.append(
            asyncio.create_task(
                orchestrator.chat(ChatRequest(session_id="second", message="second"))
            )
        )
        await asyncio.wait_for(entered["second"].wait(), timeout=5)
        assert not any(task.done() for task in tasks)
        # Cancelling one run must not cancel another session in the same directory.
        tasks[0].cancel()
        with pytest.raises(asyncio.CancelledError):
            await tasks[0]
        assert not tasks[1].done()
        release.set()
        assert (await tasks[1]).status == "completed"
    finally:
        release.set()
        for task in tasks:
            if not task.done():
                task.cancel()
        results = await asyncio.gather(*tasks, return_exceptions=True)
        for result in results:
            if isinstance(result, Exception):
                raise result


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["cancel", "fail"])
async def test_session_is_claimed_during_async_preparation(
    tmp_path, monkeypatch, outcome
):
    manager = SessionManager(tmp_path / "sessions")
    manager.create_session("session", "准备会话")
    preparing = asyncio.Event()
    release = asyncio.Event()

    async def prepare(_session_id):
        preparing.set()
        await release.wait()
        raise ValueError("preparation failed")

    async def loop(**kwargs):
        return AgentLoopResult(output="ok", turns_used=1)

    monkeypatch.setattr("blade_agent.host.orchestrator.chat.agent_loop", loop)
    orchestrator = ChatOrchestrator(
        llm=_StubLLM(),
        solution_registry=SolutionRegistry.scan_builtin(),
        session_manager=manager,
        tool_registry=_RecordingToolRegistry(),
        prompt_builder=_RecordingPromptBuilder(),
        pre_chat_hook=prepare,
    )
    request = ChatRequest(session_id="session", message="hello")
    first = asyncio.create_task(orchestrator.chat(request))
    try:
        await asyncio.wait_for(preparing.wait(), timeout=5)
        with pytest.raises(RuntimeError, match="already running"):
            await orchestrator.chat(request)
        if outcome == "cancel":
            assert orchestrator.stop("session")
            with pytest.raises(asyncio.CancelledError):
                await first
        else:
            release.set()
            with pytest.raises(ValueError, match="preparation failed"):
                await first
        assert not orchestrator.running_tasks
        orchestrator._pre_chat_hook = None
        assert (await orchestrator.chat(request)).status == "completed"
    finally:
        release.set()
        if not first.done():
            first.cancel()
        await asyncio.gather(first, return_exceptions=True)

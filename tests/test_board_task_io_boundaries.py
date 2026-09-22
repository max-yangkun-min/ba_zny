from __future__ import annotations

import threading

import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy import event

from blade_agent.host import db
from blade_agent.host.agent_board.models import AgentBoardTaskStatus
from blade_agent.host.agent_board.store import AgentBoardStore
from blade_agent.server.routes import agent_board


@pytest.mark.asyncio
@pytest.mark.parametrize("detail", [False, True], ids=["list", "detail"])
async def test_board_task_reads_and_projection_leave_event_loop(tmp_path, monkeypatch, detail):
    store = AgentBoardStore(tmp_path / "board.db")
    project = store.create(
        user_id="u1", name="Project", description="", workspace_path="/root/project",
        create_mode="blank",
    )
    task = store.create_task(
        project.id, title="Task", status=AgentBoardTaskStatus.TODO,
        assignee_type="user", assignee_name="user-1",
    )
    monkeypatch.setattr(agent_board, "get_agent_board_store", lambda: store)
    loop_thread = threading.get_ident()
    stages = []
    original_payload = agent_board._task_payload
    original_payloads = agent_board._task_payloads

    def payload(value):
        assert threading.get_ident() != loop_thread
        stages.append("projection")
        return original_payload(value) if detail else original_payloads(value)

    monkeypatch.setattr(agent_board, "_task_payload" if detail else "_task_payloads", payload)

    def query(*_args):
        assert threading.get_ident() != loop_thread
        stages.append("query")

    def commit(*_args):
        assert threading.get_ident() != loop_thread
        stages.append("commit")

    app = FastAPI()
    app.include_router(agent_board.router)

    async def current_user():
        return "u1"

    app.dependency_overrides[agent_board.get_current_user_id] = current_user
    engine = db.get_engine(tmp_path / "board.db")
    event.listen(engine, "before_cursor_execute", query)
    event.listen(engine, "commit", commit)
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
            path = f"/api/agent-board/projects/{project.id}/board-tasks"
            response = await client.get(f"{path}/{task.id}" if detail else path)
        assert response.status_code == 200
        result = response.json() if detail else response.json()[0]
        assert result["id"] == task.id
        assert "query" in stages and stages[-1] == "projection"
        if not detail:
            assert "commit" in stages
    finally:
        event.remove(engine, "before_cursor_execute", query)
        event.remove(engine, "commit", commit)

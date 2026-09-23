from __future__ import annotations

import asyncio
from types import SimpleNamespace

from blade_agent.server import prod_agent_sessions


def test_imported_solution_uses_request_credential(monkeypatch) -> None:
    received: dict[str, object] = {}

    async def resolve_pat(user_id: str, *, bearer_token: str) -> str:
        received["auth"] = (user_id, bearer_token)
        return "hub-pat"

    def create_session(intent: str, **kwargs: object) -> str:
        received["create"] = (intent, kwargs)
        return "session-1"

    monkeypatch.setattr(
        prod_agent_sessions, "get_registry_pat_for_user_async", resolve_pat
    )
    monkeypatch.setattr(
        prod_agent_sessions, "_materialize_prod_agent_skills", lambda **_: None
    )
    engine = SimpleNamespace(
        solution_registry=SimpleNamespace(
            get=lambda _id: SimpleNamespace(
                imported_skills=("org/skill",), roles=()
            )
        ),
        create_session=create_session,
    )
    record = SimpleNamespace(
        name="助手",
        solution_id="chat",
        biz_role_id="default",
        agent_template="",
        init_script="",
        initial_mode="executing",
    )

    result = asyncio.run(
        prod_agent_sessions.create_agent_record_session(
            engine=engine,
            record=record,
            user_id="alice",
            bearer_token="request-token",
        )
    )

    assert result == ("session-1", "chat")
    assert received["auth"] == ("alice", "request-token")
    assert received["create"] == (
        "助手",
        {
            "user_id": "alice",
            "solution_id": "chat",
            "biz_role_id": "default",
            "registry_token": "hub-pat",
        },
    )

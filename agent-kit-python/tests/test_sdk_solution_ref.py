from __future__ import annotations

import pytest

from blade_agent_kit.client import BladeAgentClient


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("solution_id", "expected"),
    [
        (
            "acme/expense-review",
            {
                "intent": "review",
                "solution_ref": {
                    "source": "hub",
                    "org": "acme",
                    "name": "expense-review",
                },
            },
        ),
        (
            "general_chat",
            {
                "intent": "review",
                "solution_ref": {"source": "builtin", "name": "general_chat"},
            },
        ),
        ("private-draft", {"intent": "review", "solution_id": "private-draft"}),
    ],
)
async def test_create_session_converts_valid_solution_ids_without_api_change(
    solution_id: str,
    expected: dict[str, object],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    captured: dict[str, object] = {}

    async def fake_post_json(path: str, *, json: dict) -> dict:
        captured.update(path=path, json=json)
        return {"session_id": "session-1"}

    async def fake_get_json(path: str) -> dict:
        assert path == "/api/sessions/session-1"
        return {"id": "session-1", "intent": "review"}

    client = BladeAgentClient("http://test", token="sk-blade-test")
    monkeypatch.setattr(client._rest, "post_json", fake_post_json)
    monkeypatch.setattr(client._rest, "get_json", fake_get_json)

    await client.create_session("review", solution_id=solution_id)

    assert captured == {"path": "/api/sessions", "json": expected}

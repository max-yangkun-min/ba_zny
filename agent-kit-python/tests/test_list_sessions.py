"""list_sessions pagination parsing."""

import pytest

from blade_agent_kit.client import BladeAgentClient


@pytest.mark.asyncio
async def test_list_sessions_extracts_items(monkeypatch) -> None:
    async def fake_get_json(path: str, *, params: dict | None = None) -> dict:
        assert path == "/api/sessions"
        assert params == {"limit": 100, "offset": 0}
        return {
            "items": [{"id": "s1", "intent": "a"}],
            "total": 1,
            "limit": 20,
            "offset": 0,
        }

    client = BladeAgentClient("http://test", token="sk-blade-test")
    monkeypatch.setattr(client._rest, "get_json", fake_get_json)

    sessions = await client.list_sessions()
    assert len(sessions) == 1
    assert sessions[0].id == "s1"
    assert sessions[0].intent == "a"


def test_client_requires_token(monkeypatch) -> None:
    monkeypatch.delenv("BLADE_AGENT_TOKEN", raising=False)
    with pytest.raises(ValueError, match="token is required"):
        BladeAgentClient("http://test")

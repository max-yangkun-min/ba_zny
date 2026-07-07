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


@pytest.mark.asyncio
async def test_create_session_can_create_empty_session(monkeypatch) -> None:
    captured: dict[str, object] = {}

    async def fake_post_json(path: str, *, json: dict) -> dict:
        captured["path"] = path
        captured["json"] = json
        return {"session_id": "s1", "intent": json.get("intent", "")}

    async def fake_get_session(session_id: str):
        raise RuntimeError("force fallback")

    client = BladeAgentClient("http://test", token="sk-blade-test")
    monkeypatch.setattr(client._rest, "post_json", fake_post_json)
    monkeypatch.setattr(client, "get_session", fake_get_session)

    session = await client.create_session()

    assert session.id == "s1"
    assert captured == {"path": "/api/sessions", "json": {"intent": ""}}


@pytest.mark.asyncio
async def test_create_session_can_disable_thinking(monkeypatch) -> None:
    captured: dict[str, object] = {}

    async def fake_post_json(path: str, *, json: dict) -> dict:
        captured["path"] = path
        captured["json"] = json
        return {"session_id": "s1", "intent": json.get("intent", "")}

    async def fake_get_session(session_id: str):
        raise RuntimeError("force fallback")

    client = BladeAgentClient("http://test", token="sk-blade-test")
    monkeypatch.setattr(client._rest, "post_json", fake_post_json)
    monkeypatch.setattr(client, "get_session", fake_get_session)

    session = await client.create_session("对比不开启思考", enable_thinking=False)

    assert session.id == "s1"
    assert captured == {
        "path": "/api/sessions",
        "json": {"intent": "对比不开启思考", "enable_thinking": False},
    }


@pytest.mark.asyncio
async def test_upload_session_skill_posts_json_payload(monkeypatch) -> None:
    captured: dict[str, object] = {}

    async def fake_post_json(path: str, *, json: dict) -> dict:
        captured["path"] = path
        captured["json"] = json
        return {
            "name": "partner/demo",
            "skill_dir": "/workspace/.agents/skills/partner/demo",
            "file_count": 2,
            "overwritten": False,
        }

    client = BladeAgentClient("http://test", token="sk-blade-test")
    monkeypatch.setattr(client._rest, "post_json", fake_post_json)

    result = await client.upload_session_skill(
        "s1",
        name="partner/demo",
        files=[
            {"path": "SKILL.md", "content": "---\nname: partner/demo\n---\nbody\n"},
            {"path": "tools.py", "content": "def run():\n    return 'ok'\n"},
        ],
    )

    assert captured["path"] == "/api/sessions/s1/skills:upload"
    assert captured["json"] == {
        "name": "partner/demo",
        "files": [
            {"path": "SKILL.md", "content": "---\nname: partner/demo\n---\nbody\n"},
            {"path": "tools.py", "content": "def run():\n    return 'ok'\n"},
        ],
    }
    assert result.name == "partner/demo"
    assert result.file_count == 2
    assert result.overwritten is False


def test_client_requires_token(monkeypatch) -> None:
    monkeypatch.delenv("BLADE_AGENT_TOKEN", raising=False)
    with pytest.raises(ValueError, match="token is required"):
        BladeAgentClient("http://test")

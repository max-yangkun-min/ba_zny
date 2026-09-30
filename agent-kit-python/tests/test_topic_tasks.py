import pytest
from blade_agent_kit.client import BladeAgentClient


@pytest.mark.asyncio
async def test_topic_sdk_routes_preserve_start_and_null_fields(monkeypatch):
    client = BladeAgentClient("http://test", token="test")
    calls = []

    async def post(path, *, json):
        calls.append((path, json))
        return {"id": "task"}

    async def patch(path, *, json):
        calls.append((path, json))
        return {"id": "task"}

    monkeypatch.setattr(client._rest, "post_json", post)
    monkeypatch.setattr(client._rest, "patch_json", patch)
    await client.create_topic_task("topic", "Work", owner_user_id="b", start_agent=True)
    await client.update_topic_task("topic", "task", due_date=None, status="done")
    await client.add_topic_members("topic", ["b"], role="viewer")
    assert calls == [
        (
            "/api/chat-groups/topic/tasks",
            {
                "title": "Work",
                "description": "",
                "owner_user_id": "b",
                "due_date": None,
                "start_agent": True,
            },
        ),
        ("/api/chat-groups/topic/tasks/task", {"due_date": None, "status": "done"}),
        ("/api/chat-groups/topic/members", {"user_ids": ["b"], "role": "viewer"}),
    ]


@pytest.mark.asyncio
async def test_topic_sdk_preserves_membership_fields(monkeypatch):
    client = BladeAgentClient("http://test", token="test")
    groups = [{"id": "g", "role": "viewer", "member_count": 3, "session_count": 1}]

    async def get(path):
        assert path == "/api/chat-groups"
        return groups

    monkeypatch.setattr(client._rest, "get_json", get)
    assert await client.list_chat_groups() == groups

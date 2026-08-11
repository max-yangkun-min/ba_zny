"""Dataclass payload parsing."""

import pytest

from blade_agent_kit.client import BladeAgentClient
from blade_agent_kit.events import ChatEnd, RawEvent, TurnPatch
from blade_agent_kit.models import Checkpoints, DirEntry, Session, SessionPage


def test_session_page_from_payload() -> None:
    page = SessionPage.from_payload(
        {
            "items": [{"id": "s1", "intent": "审合同", "template_id": None}],
            "total": 1,
            "limit": 20,
            "offset": 0,
        }
    )

    assert page.total == 1
    assert page.items == [
        Session(
            id="s1",
            intent="审合同",
            template_id=None,
            created_at="",
            raw={"id": "s1", "intent": "审合同", "template_id": None},
        )
    ]


def test_dir_entry_and_checkpoints_from_payload() -> None:
    entry = DirEntry.from_payload(
        {"name": "a.txt", "path": "a.txt", "is_dir": False, "created_at": 1.5, "tags": ["用户上传"]}
    )
    checkpoints_list = Checkpoints.from_payload([{"id": "c1"}])
    # server engine.list_checkpoints() 返回的真实结构
    checkpoints_nodes = Checkpoints.from_payload({"nodes": [{"id": "n1"}], "leaf_id": "n1"})

    assert entry.name == "a.txt"
    assert entry.tags == ["用户上传"]
    assert checkpoints_list.items == [{"id": "c1"}]
    assert checkpoints_nodes.items == [{"id": "n1"}]
    assert checkpoints_nodes.leaf_id == "n1"


def test_event_payloads() -> None:
    patch = TurnPatch.from_payload(
        {
            "session_id": "s1",
            "turn_id": "t1",
            "sequence": 2,
            "patch_type": "append",
            "data": {"delta": "hi"},
        }
    )
    done = ChatEnd.from_payload(
        {
            "session_id": "s1",
            "status": "completed",
            "result": {"answer": "ok"},
            "finish_reason": "terminal_tool",
        }
    )

    assert patch.kind == "turn:patch"
    assert patch.data["delta"] == "hi"
    assert done.kind == "chat:end"
    assert done.result == {"answer": "ok"}
    assert done.finish_reason == "terminal_tool"

    raw = RawEvent.from_wire(
        "s1",
        {"type": "llm:response:delta", "payload": {"content": "hi"}},
    )
    assert raw is not None
    assert raw.kind == "llm:response:delta"
    assert raw.payload == {"content": "hi"}


@pytest.mark.asyncio
async def test_list_models_exposes_gateway_base_url(monkeypatch) -> None:
    async def fake_get_json(path: str, *, params: dict | None = None) -> dict:
        assert path == "/api/config/models"
        return {
            "default": "deepseek-v3",
            "baseUrl": "http://gateway.test:31000/v1",
            "models": [{"id": "deepseek-v3", "label": "deepseek-v3"}],
        }

    client = BladeAgentClient("http://test", token="sk-blade-test")
    monkeypatch.setattr(client._rest, "get_json", fake_get_json)

    catalog = await client.list_models()
    assert catalog.default == "deepseek-v3"
    # 网关端口各部署不同，只能从这里读，不能推算
    assert catalog.base_url == "http://gateway.test:31000/v1"
    assert [m.id for m in catalog.models] == ["deepseek-v3"]

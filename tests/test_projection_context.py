from __future__ import annotations

from typing import Any

from blade_agent.host.projections import ProjectionBuilder, TurnKind, TurnProjection

from tests.projection_fixtures import FakeHistoryStore, event


def _context_entry() -> dict[str, Any]:
    return {
        "id": "context-entry-1",
        "kind": "context",
        "loop_name": "root",
        "source": {
            "kind": "agent-instructions",
            "form": "instructions",
            "key": "baseline",
            "version": 1,
            "data": {},
        },
        "message": {"role": "user", "content": "model-only context"},
        "data": {
            "contribution_name": "agent-instructions",
            "order": 100,
            "revision": "sha256:context-revision",
            "action": "published",
            "reason": "initial",
            "supersedes_entry_id": None,
            "display": {
                "title": "项目说明",
                "summary": "已读取 2 份说明",
                "sources": [
                    {"scope": "home", "adopted": True},
                    {"scope": "workspace", "adopted": True},
                ],
            },
        },
    }


def test_context_websocket_projection_matches_rest_history_projection() -> None:
    entry = _context_entry()
    streamed = ProjectionBuilder().on_event(
        event(
            "context:entry",
            seconds=0,
            payload={"loop_name": "root", "entry": entry},
        )
    )
    historical = ProjectionBuilder().from_history(FakeHistoryStore([entry]))

    assert isinstance(streamed, TurnProjection)
    assert len(historical) == 1
    assert streamed.model_dump(mode="json") == historical[0].model_dump(mode="json")
    assert streamed.kind == TurnKind.CONTEXT
    assert streamed.role == "system"
    assert streamed.blocks == []
    assert streamed.context_kind == "agent-instructions"
    assert streamed.context_key == "baseline"
    assert streamed.context_name == "agent-instructions"
    assert streamed.context_order == 100
    assert streamed.context_action == "published"
    assert streamed.context_revision == "sha256:context-revision"
    assert streamed.display_title == "项目说明"
    assert streamed.display_summary == "已读取 2 份说明"
    assert streamed.sources == [
        {"scope": "home", "adopted": True},
        {"scope": "workspace", "adopted": True},
    ]

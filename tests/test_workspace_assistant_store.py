"""WorkspaceAssistantSessionStore 单测——之前无直接覆盖，只经 route 层间接测。"""

from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.server.workspace_assistant_store import WorkspaceAssistantSessionStore


@pytest.fixture
def store(tmp_path: Path) -> WorkspaceAssistantSessionStore:
    return WorkspaceAssistantSessionStore(tmp_path / "store.sqlite")


def test_get_session_missing_returns_placeholder(store: WorkspaceAssistantSessionStore) -> None:
    result = store.get_session(user_id="u1", workspace_id="w1", biz_role_id="b1")
    assert result == {
        "user_id": "u1",
        "workspace_id": "w1",
        "biz_role_id": "b1",
        "session_id": None,
        "created_at": None,
        "updated_at": None,
    }


def test_upsert_session_creates_new_row(store: WorkspaceAssistantSessionStore) -> None:
    result = store.upsert_session(user_id="u1", workspace_id="w1", biz_role_id="b1", session_id="s1")
    assert result["session_id"] == "s1"
    assert result["created_at"] is not None
    assert result["created_at"] == result["updated_at"]


def test_upsert_session_updates_existing_and_preserves_created_at(
    store: WorkspaceAssistantSessionStore,
) -> None:
    first = store.upsert_session(user_id="u1", workspace_id="w1", biz_role_id="b1", session_id="s1")
    second = store.upsert_session(user_id="u1", workspace_id="w1", biz_role_id="b1", session_id="s2")
    assert second["session_id"] == "s2"
    assert second["created_at"] == first["created_at"]
    fetched = store.get_session(user_id="u1", workspace_id="w1", biz_role_id="b1")
    assert fetched["session_id"] == "s2"


def test_upsert_session_scoped_by_composite_key(store: WorkspaceAssistantSessionStore) -> None:
    store.upsert_session(user_id="u1", workspace_id="w1", biz_role_id="b1", session_id="s1")
    store.upsert_session(user_id="u1", workspace_id="w1", biz_role_id="b2", session_id="s2")
    r1 = store.get_session(user_id="u1", workspace_id="w1", biz_role_id="b1")
    r2 = store.get_session(user_id="u1", workspace_id="w1", biz_role_id="b2")
    assert r1["session_id"] == "s1"
    assert r2["session_id"] == "s2"

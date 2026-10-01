from __future__ import annotations

import asyncio
import json
from pathlib import Path
from threading import Event
from threading import get_ident
from types import SimpleNamespace

from fastapi import FastAPI
import pytest
from fastapi.testclient import TestClient

from blade_agent.host.sessions import JsonlHistoryStore, SessionIndex
from blade_agent.host.sessions.search_index import (
    MAX_FILES_PER_SESSION,
    SessionSearchIndex,
)
from blade_agent.host.db_models import (
    SessionSearchDocumentRow,
    SessionSearchFileIndexRow,
    SessionSearchFileRow,
)
from blade_agent.host import db
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.routes import search as search_route
from blade_agent.server.search_index_runtime import SearchIndexRuntime


def _startup_state(workspace: Path) -> dict[str, str]:
    return json.loads(
        (workspace / ".search-index-startup.json").read_text(encoding="utf-8")
    )


def _history(workspace: Path, session_id: str) -> JsonlHistoryStore:
    store = JsonlHistoryStore(
        workspace / session_id, local_writes=True,
        history_dir=workspace / session_id / ".blade" / "history",
    )
    store.create_header(session_id=session_id, intent="标题")
    return store


def _search_index(
    tmp_path: Path, *, allowed=None
) -> tuple[Path, SessionIndex, SessionSearchIndex]:  # noqa: ANN001
    workspace = tmp_path / "state"
    workspace.mkdir()
    session_index = SessionIndex(workspace)
    search_index = SessionSearchIndex(
        workspace,
        session_index=session_index,
        session_allowed=allowed,
    )
    return workspace, session_index, search_index


def test_history_indexing_does_not_materialize_external_tool_results(
    tmp_path: Path,
) -> None:
    workspace, session_index, search_index = _search_index(tmp_path)
    session_index.create("s1", "普通标题", user_id="u1")
    store = _history(workspace, "s1")
    store.append(
        {"kind": "message", "message": {"role": "user", "content": "可见问题"}}
    )
    tool_id = store.append(
        {
            "kind": "message",
            "message": {"role": "tool", "content": "原始工具结果 " + "x" * 20_000},
        }
    )

    raw_entries = search_index.index_history("s1")

    tool_entry = next(entry for entry in raw_entries if entry["id"] == tool_id)
    assert str(tool_entry["message"]["content"]).startswith("__FILE__:")
    search_index.rebuild_conversation("s1")
    with db.get_sessionmaker(workspace / ".sessions.db")() as session:
        row = session.get(SessionSearchDocumentRow, "s1")
    assert row is not None
    assert "原始工具结果" not in row.body
    assert "可见问题" in row.body


def test_context_entries_do_not_leak_into_conversation_search(
    tmp_path: Path,
) -> None:
    workspace, session_index, search_index = _search_index(tmp_path)
    session_index.create("s1", "普通标题", user_id="u1")
    store = _history(workspace, "s1")
    store.append(
        {
            "kind": "context",
            "source": {
                "kind": "runtime-context",
                "form": "snapshot",
                "key": "内部说明密钥",
            },
            "message": {"role": "user", "content": "内部说明密钥"},
            "data": {
                "contribution_name": "runtime-context",
                "display": {"title": "内部说明密钥", "sources": []},
            },
        }
    )
    store.append(
        {"kind": "message", "message": {"role": "user", "content": "用户可见问题"}}
    )

    search_index.rebuild_conversation("s1")

    assert search_index.search(user_id="u1", q="内部说明").items == []
    assert search_index.search(user_id="u1", q="用户可见").items


def test_history_signature_detects_append_after_reserved_sequence(
    tmp_path: Path,
) -> None:
    workspace, session_index, search_index = _search_index(tmp_path)
    session_index.create("s1", "标题", user_id="u1")
    store = _history(workspace, "s1")
    store.append(
        {"kind": "message", "message": {"role": "user", "content": "第一版"}}
    )
    session_index.next_sequence("s1")
    search_index.rebuild_conversation("s1")

    store.append(
        {"kind": "message", "message": {"role": "user", "content": "崩溃前漏掉"}}
    )

    assert search_index.stale_session_ids() == ["s1"]
    search_index.rebuild_conversation("s1")
    assert search_index.search(user_id="u1", q="漏掉").items


@pytest.mark.parametrize("change", ["append", "replace"])
def test_history_signature_keeps_read_snapshot_stale_after_concurrent_change(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, change: str,
) -> None:
    from blade_agent.host.sessions.history import history_stat_signature

    workspace, session_index, search_index = _search_index(tmp_path)
    session_index.create("s1", "标题", user_id="u1")
    store = _history(workspace, "s1")
    first_id = store.append(
        {"kind": "message", "message": {"role": "user", "content": "旧正文"}}
    )
    path = workspace / "s1" / ".blade" / "history" / "session.jsonl"
    original_signature = history_stat_signature(path)
    appended = json.dumps({
        "kind": "message", "id": "later", "parent_id": first_id,
        "message": {"role": "assistant", "content": "稍后追加的正文"},
    }) + "\n"
    apply = store._apply_loaded_entry
    changed = False

    def apply_and_change(raw):
        nonlocal changed
        apply(raw)
        if changed:
            return
        changed = True
        # The parser already holds its bytes; a writer commits before load ends.
        if change == "append":
            with path.open("a", encoding="utf-8") as handle:
                handle.write(appended)
        else:
            replacement = path.with_suffix(".replacement")
            replacement.write_text(path.read_text() + appended, encoding="utf-8")
            replacement.replace(path)

    monkeypatch.setattr(store, "_apply_loaded_entry", apply_and_change)
    monkeypatch.setattr(search_index, "_history_store", lambda _sid: store)
    search_index.rebuild_conversation("s1")

    assert store.source_signature == original_signature
    assert store.source_signature != history_stat_signature(path)
    assert search_index.search(user_id="u1", q="稍后追加").items == []
    assert search_index.stale_session_ids() == ["s1"]
    search_index.rebuild_conversation("s1")
    assert search_index.search(user_id="u1", q="稍后追加").items
    assert search_index.stale_session_ids() == []


def test_history_signature_ignores_detached_post_chat_followup(
    tmp_path: Path,
) -> None:
    workspace, session_index, search_index = _search_index(tmp_path)
    session_index.create("s1", "标题", user_id="u1")
    store = _history(workspace, "s1")
    store.append(
        {"kind": "message", "message": {"role": "user", "content": "正文"}}
    )
    search_index.rebuild_conversation("s1")

    store.append_annotation(
        {
            "kind": "post_chat_followup",
            "loop_name": "root",
            "data": {"recaption": "整理后的标题", "suggestions": ["继续"]},
        }
    )

    assert search_index.stale_session_ids() == []
    assert search_index.has_stale_session_for_user("u1") is False


def test_history_signature_ignores_detached_turn_timing(tmp_path: Path) -> None:
    workspace, session_index, search_index = _search_index(tmp_path)
    session_index.create("s1", "标题", user_id="u1")
    store = _history(workspace, "s1")
    store.append(
        {"kind": "message", "message": {"role": "user", "content": "正文"}}
    )
    search_index.rebuild_conversation("s1")

    store.append_annotation(
        {
            "kind": "turn_timing",
            "loop_name": "root",
            "data": {"turn_id": "turn-1", "first_token_delivery_ms": 12.5},
        }
    )

    assert search_index.stale_session_ids() == []
    assert search_index.has_stale_session_for_user("u1") is False


def test_history_signature_stays_stale_when_message_follows_post_chat_followup(
    tmp_path: Path,
) -> None:
    workspace, session_index, search_index = _search_index(tmp_path)
    session_index.create("s1", "标题", user_id="u1")
    store = _history(workspace, "s1")
    store.append(
        {"kind": "message", "message": {"role": "user", "content": "第一版"}}
    )
    search_index.rebuild_conversation("s1")

    store.append_annotation(
        {"kind": "post_chat_followup", "loop_name": "root", "data": {}}
    )
    store.append(
        {"kind": "message", "message": {"role": "assistant", "content": "新增正文"}}
    )

    assert search_index.stale_session_ids() == ["s1"]


def test_history_signature_detects_rewind_after_restart(tmp_path: Path) -> None:
    workspace, session_index, search_index = _search_index(tmp_path)
    session_index.create("s1", "标题", user_id="u1")
    store = _history(workspace, "s1")
    first = store.append(
        {"kind": "message", "message": {"role": "user", "content": "保留内容"}}
    )
    store.append(
        {"kind": "message", "message": {"role": "assistant", "content": "应被移除"}}
    )
    session_index.next_sequence("s1")
    search_index.rebuild_conversation("s1")

    store.truncate_to(first)
    restarted = SessionSearchIndex(workspace, session_index=SessionIndex(workspace))

    assert restarted.stale_session_ids() == ["s1"]
    restarted.rebuild_conversation("s1")
    assert restarted.search(user_id="u1", q="移除").items == []
    assert restarted.search(user_id="u1", q="保留").items


def test_startup_reconciliation_queues_all_accessible_sessions(tmp_path: Path) -> None:
    _workspace, _session_index, _search_index_instance = _search_index(tmp_path)

    class StartupIndex:
        index = SimpleNamespace(get=lambda _session_id: None)

        def stale_session_ids(self):
            return ["stale"]

        def session_ids_with_accessible_workspaces(self):
            return ["existing", "stale"]

        def mark_files_stale_many(self, session_ids: list[str]) -> dict[str, str]:
            return {
                session_id: "startup-generation"
                for session_id in session_ids
            }

    runtime = SearchIndexRuntime(StartupIndex())
    asyncio.run(runtime.reconcile_startup())

    assert set(runtime._pending) == {"existing", "stale"}
    assert runtime._pending["existing"].files is True
    assert runtime._pending["existing"].conversation is False
    assert runtime._pending["stale"].conversation is True
    assert runtime._pending["stale"].files is True


@pytest.mark.asyncio
async def test_startup_reconciliation_fences_all_candidates_before_queueing() -> None:
    marker_started = Event()
    release_marker = Event()
    calls: list[tuple[str, str]] = []

    class StartupIndex:
        index = SimpleNamespace(
            get=lambda _session_id: SimpleNamespace(user_id="alice")
        )

        def stale_session_ids(self) -> list[str]:
            return ["s1"]

        def session_ids_with_accessible_workspaces(self) -> list[str]:
            return ["s1", "s2"]

        def mark_files_stale_many(self, session_ids: list[str]) -> dict[str, str]:
            calls.extend(("mark", session_id) for session_id in session_ids)
            marker_started.set()
            assert release_marker.wait(2)
            return {
                session_id: f"generation-{session_id}"
                for session_id in session_ids
            }

    runtime = SearchIndexRuntime(StartupIndex())
    try:
        reconciliation = asyncio.create_task(runtime.reconcile_startup())
        await asyncio.to_thread(marker_started.wait, 2)

        # The first marker may already be durable, but no candidate is exposed
        # to the worker until every startup marker has been persisted.
        assert runtime._pending == {}
        assert runtime._queue.empty()
        assert runtime.indexing_for_user("alice") is True

        release_marker.set()
        await reconciliation
        assert set(runtime._pending) == {"s1", "s2"}
        assert runtime._pending["s1"].conversation is True
        assert runtime._pending["s1"].files is True
        assert runtime._pending["s2"].conversation is False
        assert runtime._pending["s2"].files is True
    finally:
        release_marker.set()
        await runtime.stop()

    assert calls == [("mark", "s1"), ("mark", "s2")]


@pytest.mark.asyncio
async def test_startup_reconciliation_fences_file_projection_without_workspace(
    tmp_path: Path,
) -> None:
    workspace, session_index, search_index = _search_index(tmp_path)
    session_index.create("s1", "标题", user_id="alice")
    root = workspace / "s1" / "workspace"
    root.mkdir(parents=True)
    _history(workspace, "s1").append(
        {"kind": "message", "message": {"role": "user", "content": "正文"}}
    )
    search_index.rebuild_conversation("s1")
    search_index.rebuild_files("s1")
    root.rmdir()

    runtime = SearchIndexRuntime(search_index)
    await runtime.reconcile_startup()

    assert runtime._pending["s1"].files is True
    with db.get_sessionmaker(workspace / ".sessions.db")() as db_session:
        marker = db_session.get(SessionSearchFileIndexRow, "s1")
    assert marker is not None
    assert marker.indexed_at.startswith("pending:")


@pytest.mark.asyncio
async def test_indexing_for_user_honors_durable_pending_file_marker(
    tmp_path: Path,
) -> None:
    workspace, session_index, search_index = _search_index(tmp_path)
    session_index.create("s1", "标题", user_id="alice")
    _history(workspace, "s1").append(
        {"kind": "message", "message": {"role": "user", "content": "正文"}}
    )
    search_index.rebuild_conversation("s1")
    search_index.rebuild_files("s1")
    search_index.mark_files_stale("s1")

    runtime = SearchIndexRuntime(search_index)

    assert runtime.indexing_for_user("alice") is True
    assert runtime.indexing_for_user("bob") is False


@pytest.mark.asyncio
async def test_startup_reconciliation_publishes_pending_then_ready_state(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "state"
    workspace.mkdir()
    state_workspace = workspace
    marker_started = Event()
    release_marker = Event()

    class StartupIndex:
        workspace = state_workspace
        index = SimpleNamespace(get=lambda _session_id: None)

        def stale_session_ids(self) -> list[str]:
            return []

        def session_ids_with_accessible_workspaces(self) -> list[str]:
            return ["s1"]

        def mark_files_stale_many(self, _session_ids: list[str]) -> dict[str, str]:
            marker_started.set()
            assert release_marker.wait(2)
            return {"s1": "g1"}

    runtime = SearchIndexRuntime(StartupIndex())
    reconciliation = asyncio.create_task(runtime.reconcile_startup())
    await asyncio.wait_for(asyncio.to_thread(marker_started.wait, 2), timeout=1)
    assert _startup_state(workspace)["state"] == "pending"
    release_marker.set()
    await reconciliation

    state = _startup_state(workspace)
    assert state["state"] == "ready"
    assert state["generation"]


@pytest.mark.asyncio
async def test_startup_reconciliation_publishes_error_after_scan_failure(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "state"
    workspace.mkdir()
    state_workspace = workspace

    class FailingStartupIndex:
        workspace = state_workspace
        index = SimpleNamespace(get=lambda _session_id: None)

        def stale_session_ids(self) -> list[str]:
            raise OSError("database unavailable")

        def session_ids_with_accessible_workspaces(self) -> list[str]:
            return []

    await SearchIndexRuntime(FailingStartupIndex()).reconcile_startup()

    state = _startup_state(workspace)
    assert state["state"] == "error"
    assert state["generation"]


@pytest.mark.asyncio
async def test_startup_reconciliation_rejects_partial_marker_batch(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "state"
    workspace.mkdir()
    state_workspace = workspace

    class PartialStartupIndex:
        workspace = state_workspace
        index = SimpleNamespace(get=lambda _session_id: None)

        def stale_session_ids(self) -> list[str]:
            return []

        def session_ids_with_accessible_workspaces(self) -> list[str]:
            return ["s1", "s2"]

        def mark_files_stale_many(self, _session_ids: list[str]) -> dict[str, str]:
            # A concrete writer may intentionally omit a session which was
            # deleted or moved after candidate collection.  Still queue every
            # session for which a durable fence was committed.
            return {"s1": "g1"}

    runtime = SearchIndexRuntime(PartialStartupIndex())
    await runtime.reconcile_startup()

    assert set(runtime._pending) == {"s1"}
    assert runtime._pending["s1"].files is True
    assert runtime._pending["s1"].file_token == "g1"
    assert "s2" not in runtime._pending
    assert _startup_state(workspace)["state"] == "ready"


def test_empty_workspace_has_a_file_index_presence_marker(tmp_path: Path) -> None:
    workspace, session_index, search_index = _search_index(tmp_path)
    session_index.create("s1", "标题", user_id="u1")
    root = workspace / "empty"
    root.mkdir()
    search_index.session_workspace = lambda _session_id: root

    search_index.rebuild_files("s1")

    assert search_index.session_ids_without_files() == []
    with db.get_sessionmaker(workspace / ".sessions.db")() as session:
        assert session.get(SessionSearchFileIndexRow, "s1") is not None


def test_file_stale_markers_are_persisted_as_one_batch(tmp_path: Path) -> None:
    workspace, session_index, search_index = _search_index(tmp_path)
    session_index.create("s1", "标题一", user_id="u1")
    session_index.create("s2", "标题二", user_id="u1")

    tokens = search_index.mark_files_stale_many(["s1", "s2", "s1"])

    assert set(tokens) == {"s1", "s2"}
    with db.get_sessionmaker(workspace / ".sessions.db")() as session:
        rows = {
            row.session_id: row.indexed_at
            for row in session.query(SessionSearchFileIndexRow).all()
        }
    assert set(rows) == {"s1", "s2"}
    assert rows["s1"] == f"pending:{tokens['s1']}"
    assert rows["s2"] == f"pending:{tokens['s2']}"


def test_file_rebuild_does_not_publish_after_newer_invalidation(tmp_path: Path) -> None:
    workspace, session_index, search_index = _search_index(tmp_path)
    session_index.create("s1", "标题", user_id="u1")
    root = workspace / "files"
    root.mkdir()
    search_index.session_workspace = lambda _session_id: root
    (root / "old.txt").write_text("old", encoding="utf-8")
    search_index.rebuild_files("s1")

    old_token = "old-generation"
    requested_token = "new-generation"
    new_token = search_index.mark_files_stale("s1", requested_token)
    assert new_token == requested_token
    (root / "old.txt").unlink()
    (root / "new.txt").write_text("new", encoding="utf-8")

    assert search_index.rebuild_files("s1", pending_token=old_token) is False
    with db.get_sessionmaker(workspace / ".sessions.db")() as session:
        marker = session.get(SessionSearchFileIndexRow, "s1")
        rows = session.query(SessionSearchFileRow).filter_by(session_id="s1").all()
    assert marker is not None
    assert marker.indexed_at == f"pending:{new_token}"
    assert [row.path for row in rows] == ["old.txt"]

    assert search_index.rebuild_files("s1", pending_token=new_token) is True
    with db.get_sessionmaker(workspace / ".sessions.db")() as session:
        marker = session.get(SessionSearchFileIndexRow, "s1")
        rows = session.query(SessionSearchFileRow).filter_by(session_id="s1").all()
    assert marker is not None
    assert not marker.indexed_at.startswith("pending:")
    assert [row.path for row in rows] == ["new.txt"]


def test_file_limit_accepts_exactly_5000_and_warns_only_when_more(
    tmp_path: Path, monkeypatch, caplog
) -> None:  # noqa: ANN001
    workspace, session_index, search_index = _search_index(tmp_path)
    session_index.create("s1", "标题", user_id="u1")
    root = workspace / "files"
    root.mkdir()
    search_index.session_workspace = lambda _session_id: root

    monkeypatch.setattr(
        "blade_agent.host.sessions.search_index.iter_visible_files",
        lambda _root: (f"file-{index}.txt" for index in range(MAX_FILES_PER_SESSION)),
    )
    search_index.rebuild_files("s1")
    with db.get_sessionmaker(workspace / ".sessions.db")() as session:
        assert session.query(SessionSearchFileRow).count() == MAX_FILES_PER_SESSION
    assert "has more than" not in caplog.text

    monkeypatch.setattr(
        "blade_agent.host.sessions.search_index.iter_visible_files",
        lambda _root: (
            f"file-{index}.txt" for index in range(MAX_FILES_PER_SESSION + 1)
        ),
    )
    search_index.rebuild_files("s1")
    with db.get_sessionmaker(workspace / ".sessions.db")() as session:
        assert session.query(SessionSearchFileRow).count() == MAX_FILES_PER_SESSION
    assert "has more than 5000 searchable files" in caplog.text


def test_title_is_searchable_before_conversation_projection_exists(
    tmp_path: Path,
) -> None:
    _workspace, session_index, search_index = _search_index(tmp_path)
    session_index.create("s1", "季度经营复盘", user_id="u1")

    result = search_index.search(user_id="u1", q="经营复盘")

    assert [(item.session.id, item.matched) for item in result.items] == [
        ("s1", "title")
    ]


def test_search_truncated_counts_single_category_overflow(tmp_path: Path) -> None:
    _workspace, session_index, search_index = _search_index(tmp_path)
    for index in range(51):
        session_index.create(
            f"conversation-{index:02d}", f"共同关键词 对话 {index}", user_id="u1"
        )

    result = search_index.search(user_id="u1", q="共同关键词", limit=50)

    assert len(result.items) == 50
    assert result.truncated is True


def test_search_truncated_counts_combined_candidates(tmp_path: Path) -> None:
    workspace, session_index, search_index = _search_index(tmp_path)
    root = workspace / "files"
    root.mkdir()
    search_index.session_workspace = lambda _session_id: root
    for index in range(30):
        session_id = f"conversation-{index:02d}"
        session_index.create(session_id, f"共同关键词 对话 {index}", user_id="u1")
    for index in range(30):
        session_id = f"file-{index:02d}"
        session_index.create(session_id, "无关标题", user_id="u1")
        (root / f"共同关键词-{index:02d}.txt").write_text("x", encoding="utf-8")
        search_index.rebuild_files(session_id)

    result = search_index.search(user_id="u1", q="共同关键词", limit=50)

    assert len(result.items) == 50
    assert result.truncated is True


def test_disallowed_candidates_do_not_consume_result_limit(tmp_path: Path) -> None:
    allowed_ids = {f"allowed-{index:02d}" for index in range(5)}
    _workspace, session_index, search_index = _search_index(
        tmp_path, allowed=lambda session_id: session_id in allowed_ids
    )
    for index in range(5):
        session_index.create(
            f"blocked-{index:02d}", f"共同标题 {index}", user_id="u1"
        )
    for index in range(5):
        session_index.create(
            f"allowed-{index:02d}", f"共同标题 {index}", user_id="u1"
        )

    result = search_index.search(user_id="u1", q="共同标题", limit=5)

    assert {item.session.id for item in result.items} == allowed_ids
    assert result.truncated is False


def test_search_projection_is_filtered_by_user_at_database_query(
    tmp_path: Path,
) -> None:
    workspace, session_index, search_index = _search_index(tmp_path)
    for session_id, user_id in (("mine", "alice"), ("other", "bob")):
        session_index.create(session_id, "无关标题", user_id=user_id)
        store = _history(workspace, session_id)
        store.append(
            {"kind": "message", "message": {"role": "user", "content": "机密关键词"}}
        )
        search_index.rebuild_conversation(session_id)

    result = search_index.search(user_id="alice", q="关键词")

    assert [item.session.id for item in result.items] == ["mine"]


def test_search_route_passes_user_and_params_and_serializes(monkeypatch, tmp_path: Path) -> None:  # noqa: ANN001
    _workspace, session_index, _search_index_instance = _search_index(tmp_path)
    session = session_index.create("s1", "预算报告", user_id="alice")
    calls: list[tuple[str, str, int]] = []
    indexing_calls: list[str] = []

    class FakeIndex:
        def search(self, *, user_id: str, q: str, limit: int):  # noqa: ANN001
            calls.append((user_id, q, limit))
            return SimpleNamespace(
                items=[
                    SimpleNamespace(
                        type="file",
                        session=session,
                        snippet="reports/预算.xlsx",
                        matched="name",
                        path="reports/预算.xlsx",
                        name="预算.xlsx",
                    )
                ],
                truncated=True,
            )

    def indexing_for_user(user_id: str) -> bool:
        indexing_calls.append(user_id)
        return user_id == "alice"

    runtime = SimpleNamespace(
        index=FakeIndex(),
        indexing_for_user=indexing_for_user,
    )
    monkeypatch.setattr(search_route, "get_search_index_runtime", lambda: runtime)
    app = FastAPI()
    app.include_router(search_route.router)
    app.dependency_overrides[search_route.get_current_auth] = lambda: AuthenticatedUser(
        user_id="alice", username="alice", avatar_url=None
    )

    response = TestClient(app).get("/api/search", params={"q": "预算", "limit": 7})

    assert response.status_code == 200
    assert calls == [("alice", "预算", 7)]
    assert indexing_calls == ["alice"]
    payload = response.json()
    assert payload["indexing"] is True
    assert payload["truncated"] is True
    assert payload["items"] == [
        {
            "type": "file",
            "session": payload["items"][0]["session"],
            "snippet": "reports/预算.xlsx",
            "matched": "name",
            "path": "reports/预算.xlsx",
            "name": "预算.xlsx",
        }
    ]
    assert payload["items"][0]["session"]["id"] == "s1"


def test_search_route_checks_indexing_status_in_a_worker_thread(monkeypatch, tmp_path: Path) -> None:
    _workspace, session_index, _search_index_instance = _search_index(tmp_path)
    session_index.create("s1", "标题", user_id="alice")
    caller_thread = get_ident()
    indexing_threads: list[int] = []

    class FakeIndex:
        def search(self, **_kwargs):
            return SimpleNamespace(items=[], truncated=False)

    def indexing_for_user(_user_id: str) -> bool:
        indexing_threads.append(get_ident())
        return False

    runtime = SimpleNamespace(index=FakeIndex(), indexing_for_user=indexing_for_user)
    monkeypatch.setattr(search_route, "get_search_index_runtime", lambda: runtime)
    app = FastAPI()
    app.include_router(search_route.router)
    app.dependency_overrides[search_route.get_current_auth] = lambda: AuthenticatedUser(
        user_id="alice", username="alice", avatar_url=None
    )

    response = TestClient(app).get("/api/search", params={"q": "预算"})

    assert response.status_code == 200
    assert indexing_threads and indexing_threads[0] != caller_thread


def test_indexing_status_is_scoped_to_the_authenticated_user() -> None:
    class FakeSessionIndex:
        def get(self, session_id: str):  # noqa: ANN001
            return SimpleNamespace(user_id=session_id)

    projection = SimpleNamespace(
        index=FakeSessionIndex(),
        has_stale_session_for_user=lambda _user_id: False,
    )
    runtime = SearchIndexRuntime(projection)
    runtime.request("alice", conversation=True)

    assert runtime.indexing_for_user("alice") is True
    assert runtime.indexing_for_user("bob") is False


@pytest.mark.asyncio
async def test_runtime_preserves_pending_marker_after_rebuild_failure() -> None:
    calls: list[tuple[object, ...]] = []

    class FailingIndex:
        index = SimpleNamespace(
            get=lambda _session_id: SimpleNamespace(user_id="alice")
        )

        def mark_files_stale(self, session_id: str) -> str:
            calls.append(("mark", session_id))
            return "generation-1"

        def rebuild_files(self, session_id: str, **kwargs: object) -> bool:
            calls.append(("rebuild", session_id, kwargs))
            raise OSError("temporary scan failure")

        def clear_files_stale(self, session_id: str, token: str) -> bool:
            calls.append(("clear", session_id, token))
            return True

        def has_stale_session_for_user(self, _user_id: str) -> bool:
            return False

    runtime = SearchIndexRuntime(FailingIndex())
    await runtime.start()
    try:
        await runtime.request_async("s1", files=True)
        await asyncio.wait_for(runtime._queue.join(), timeout=1)
    finally:
        await runtime.stop()

    assert calls == [
        ("mark", "s1"),
        ("rebuild", "s1", {"pending_token": "generation-1"}),
    ]


@pytest.mark.asyncio
async def test_runtime_retries_failed_marker_before_file_rebuild(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[tuple[object, ...]] = []
    retry_finished = Event()

    class MarkerFailureIndex:
        index = SimpleNamespace(
            get=lambda _session_id: SimpleNamespace(user_id="alice")
        )

        def mark_files_stale(self, session_id: str) -> str:
            calls.append(("mark", session_id))
            if len([call for call in calls if call[0] == "mark"]) == 1:
                raise OSError("database unavailable")
            retry_finished.set()
            return "generation-retry"

        def rebuild_files(self, session_id: str, **kwargs: object) -> bool:
            calls.append(("rebuild", session_id, kwargs))
            return True

        def has_stale_session_for_user(self, _user_id: str) -> bool:
            return False

    monkeypatch.setattr(
        "blade_agent.server.search_index_runtime._FILE_MARKER_RETRY_DELAY_SECONDS",
        0,
    )
    runtime = SearchIndexRuntime(MarkerFailureIndex())
    await runtime.start()
    try:
        await runtime.request_async("s1", files=True)
        # The failed marker is visible immediately, before the retry thread
        # has had a chance to commit a generation.
        assert runtime.indexing_for_user("alice") is True
        assert runtime._pending == {}
        assert runtime._queue.empty()
        await asyncio.wait_for(asyncio.to_thread(retry_finished.wait, 1), timeout=1)
        await asyncio.wait_for(runtime._queue.join(), timeout=1)
        assert runtime._failed_file_requests == set()
        assert runtime.indexing_for_user("alice") is False
    finally:
        await runtime.stop()

    assert calls == [
        ("mark", "s1"),
        ("mark", "s1"),
        ("rebuild", "s1", {"pending_token": "generation-retry"}),
    ]


@pytest.mark.asyncio
async def test_runtime_keeps_failed_marker_fail_closed_after_bounded_retry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[str] = []

    class AlwaysFailingIndex:
        index = SimpleNamespace(
            get=lambda _session_id: SimpleNamespace(user_id="alice")
        )

        def mark_files_stale(self, session_id: str) -> str:
            calls.append(session_id)
            raise OSError("database unavailable")

        def rebuild_files(self, *_args: object, **_kwargs: object) -> bool:
            raise AssertionError("unfenced file rebuild must never run")

        def has_stale_session_for_user(self, _user_id: str) -> bool:
            return False

    monkeypatch.setattr(
        "blade_agent.server.search_index_runtime._FILE_MARKER_RETRY_DELAY_SECONDS",
        0,
    )
    runtime = SearchIndexRuntime(AlwaysFailingIndex())
    await runtime.start()
    try:
        await runtime.request_async("s1", files=True)
        # Let the one-shot retry finish. The retry hops through
        # ``asyncio.to_thread``: a fixed number of zero-second yields does not
        # advance real time, and on a loaded CI worker the executor thread may
        # not get scheduled within a handful of yields. Poll with a bounded
        # real-time budget instead (repo rule: 有上限的条件轮询).
        deadline = asyncio.get_running_loop().time() + 5
        while asyncio.get_running_loop().time() < deadline:
            if len(calls) >= 2 and not runtime._file_retry_tasks:
                break
            await asyncio.sleep(0.01)
        assert calls == ["s1", "s1"]
        assert runtime._failed_file_requests == {"s1"}
        assert runtime.indexing_for_user("alice") is True
        assert runtime._pending == {}
        assert runtime._queue.empty()
    finally:
        await runtime.stop()


@pytest.mark.asyncio
async def test_cancelled_request_still_enqueues_after_marker_commit() -> None:
    marker_started = Event()
    release_marker = Event()
    calls: list[tuple[object, ...]] = []

    class BlockingMarkerIndex:
        index = SimpleNamespace(
            get=lambda _session_id: SimpleNamespace(user_id="alice")
        )

        def mark_files_stale(self, session_id: str) -> str:
            calls.append(("mark-start", session_id))
            marker_started.set()
            assert release_marker.wait(2)
            calls.append(("mark-done", session_id))
            return "generation-2"

        def rebuild_files(self, session_id: str, **kwargs: object) -> bool:
            calls.append(("rebuild", session_id, kwargs))
            return True

        def has_stale_session_for_user(self, _user_id: str) -> bool:
            return False

    runtime = SearchIndexRuntime(BlockingMarkerIndex())
    await runtime.start()
    try:
        request = asyncio.create_task(runtime.request_async("s1", files=True))
        await asyncio.to_thread(marker_started.wait, 2)
        request.cancel()
        release_marker.set()

        with pytest.raises(asyncio.CancelledError):
            await request
        await asyncio.wait_for(runtime._queue.join(), timeout=1)
    finally:
        await runtime.stop()

    # The cancelled caller still waits for the shielded persist+enqueue pair.
    assert calls == [
        ("mark-start", "s1"),
        ("mark-done", "s1"),
        ("rebuild", "s1", {"pending_token": "generation-2"}),
    ]
    assert runtime._pending == {}


def test_schedule_search_index_rebuild_is_best_effort(monkeypatch) -> None:  # noqa: ANN001
    from blade_agent.server import search_index_runtime

    requested: list[str] = []
    monkeypatch.setattr(
        "blade_agent.server.deps.get_search_index_runtime",
        lambda: SimpleNamespace(request_session=requested.append),
    )

    search_index_runtime.schedule_search_index_rebuild("s1")
    assert requested == ["s1"]

    monkeypatch.setattr(
        "blade_agent.server.deps.get_search_index_runtime",
        lambda: (_ for _ in ()).throw(RuntimeError("runtime unavailable")),
    )
    search_index_runtime.schedule_search_index_rebuild("s2")


def test_disallowed_session_is_not_indexed_or_reconciled(tmp_path: Path) -> None:
    workspace, session_index, search_index = _search_index(
        tmp_path,
        allowed=lambda session_id: session_id == "local",
    )
    session_index.create("remote", "远端标题", user_id="u1")
    remote_root = workspace / "remote-workspace"
    remote_root.mkdir()
    (remote_root / "remote.txt").write_text("x", encoding="utf-8")
    search_index.session_workspace = lambda _session_id: remote_root

    search_index.rebuild_session("remote")

    assert search_index.search(user_id="u1", q="远端").items == []
    assert search_index.stale_session_ids() == []
    assert search_index.session_ids_without_files() == []
    assert not (workspace / "remote" / "workspace").exists()

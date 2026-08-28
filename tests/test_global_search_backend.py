from __future__ import annotations

import asyncio
from pathlib import Path
from threading import get_ident
from types import SimpleNamespace

from fastapi import FastAPI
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


def _history(workspace: Path, session_id: str) -> JsonlHistoryStore:
    store = JsonlHistoryStore(
        workspace / session_id,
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

    runtime = SearchIndexRuntime(StartupIndex())
    asyncio.run(runtime.reconcile_startup())

    assert set(runtime._pending) == {"existing", "stale"}
    assert runtime._pending["existing"].files is True
    assert runtime._pending["existing"].conversation is False
    assert runtime._pending["stale"].conversation is True
    assert runtime._pending["stale"].files is True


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

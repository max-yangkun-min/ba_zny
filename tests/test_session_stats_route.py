"""`GET /api/sessions/{id}/stats` 的接线与授权回归（#2581 D2）。

分两层：
- 引擎层用真实 `JsonlHistoryStore` 验证快照 + 折叠的接线；
- 路由层验证授权分支与响应透传（鉴权依赖由 FastAPI 注入，这里显式传 user_id）。
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi import HTTPException

from blade_agent.host.engine import Engine
from blade_agent.host.sessions.history import JsonlHistoryStore
from blade_agent.server.routes import sessions, sessions_helpers


def _recorded_store(tmp_path: Path) -> JsonlHistoryStore:
    store = JsonlHistoryStore(tmp_path, local_writes=True)
    store.append(
        {
            "kind": "message",
            "message": {
                "role": "assistant",
                "content": "ok",
                "_started_at": "2026-01-01T00:00:00+00:00",
                "_duration_ms": 1800,
                "_first_token_ms": 250,
                "_stream_duration_ms": 1500,
                "_usage": {"prompt_tokens": 100, "completion_tokens": 30},
            },
        }
    )
    return store


def _engine_with(store: Any, *, user_id: str = "owner", shared: bool = False) -> Any:
    """把真实 `Engine.get_session_stats` 绑到一个最小宿主上。"""
    host = SimpleNamespace(
        _get_existing_modern_session=lambda session_id: None,
        _session_manager=SimpleNamespace(history_store=lambda session_id: store),
        get_session=lambda session_id: SimpleNamespace(user_id=user_id, shared=shared),
    )
    host.get_session_stats = Engine.get_session_stats.__get__(host, type(host))
    return host


def test_engine_stats_returns_measured_metrics(tmp_path: Path) -> None:
    store = _recorded_store(tmp_path)
    # run_timing 注解挂在首条 assistant 条目上，代表一次用户轮。
    first_id = str(store.entries()[-1]["id"])
    store.append_annotation(
        {
            "kind": "run_timing",
            "loop_name": "root",
            "data": {
                "run_id": "r1",
                "scope": "chat",
                "anchor_entry_id": first_id,
                "started_at": "2026-01-01T00:00:00+00:00",
                "duration_ms": 2500,
                "status": "completed",
            },
        }
    )
    payload = _engine_with(store).get_session_stats("session-1")

    assert payload["branch_tip"] == store.active_branch
    assert payload["main"]["model_requests"]["sample_count"] == 1
    assert payload["main"]["model_duration_ms"]["total"] == 1800
    assert payload["main"]["ttft_ms"]["value"] == 250.0
    assert payload["main"]["chat_turn_duration_ms"]["value"] == 2500.0
    assert payload["total"]["model_requests"]["sample_count"] == 1
    assert payload["subagents"]["model_requests"]["sample_count"] == 0
    assert isinstance(payload["as_of"], str)


def test_engine_stats_reports_missing_samples_as_null(tmp_path: Path) -> None:
    store = JsonlHistoryStore(tmp_path, local_writes=True)
    store.append({"kind": "message", "message": {"role": "assistant", "content": "old"}})
    payload = _engine_with(store).get_session_stats("session-1")
    # 没有真实请求边界 → 不是样本，也不编造平均值。
    assert payload["main"]["model_requests"]["value"] is None
    assert payload["main"]["ttft_ms"]["value"] is None
    assert payload["total"]["tool_duration_ms"]["value"] is None


def test_stats_route_returns_engine_payload(monkeypatch) -> None:
    engine = _engine_with(None, user_id="owner")
    engine.get_session_stats = lambda session_id: {"branch_tip": "tip", "marker": True}
    monkeypatch.setattr(sessions, "get_engine", lambda: engine)
    assert sessions.get_session_stats("session-1", "owner") == {
        "branch_tip": "tip",
        "marker": True,
    }


def test_stats_route_allows_shared_viewer(monkeypatch) -> None:
    engine = _engine_with(None, user_id="owner", shared=True)
    engine.get_session_stats = lambda session_id: {"marker": True}
    monkeypatch.setattr(sessions, "get_engine", lambda: engine)
    assert sessions.get_session_stats("session-1", "viewer") == {"marker": True}


def test_stats_route_rejects_other_user(monkeypatch) -> None:
    engine = _engine_with(None, user_id="owner", shared=False)
    monkeypatch.setattr(sessions, "get_engine", lambda: engine)
    # 授权判定在 sessions_helpers 里：非 owner、未分享、也非协作项目成员 → 403。
    monkeypatch.setattr(
        sessions_helpers, "_is_session_project_member", lambda *args: False
    )
    with pytest.raises(HTTPException) as excinfo:
        sessions.get_session_stats("session-1", "intruder")
    assert excinfo.value.status_code == 403


def test_stats_route_404_for_unknown_session(monkeypatch) -> None:
    engine = SimpleNamespace(get_session=lambda session_id: None)
    monkeypatch.setattr(sessions, "get_engine", lambda: engine)
    with pytest.raises(HTTPException) as excinfo:
        sessions.get_session_stats("missing", "owner")
    assert excinfo.value.status_code == 404

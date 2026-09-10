"""MCP App model-context persistence: CAS, idempotency and bounded state."""

from __future__ import annotations

import threading
from pathlib import Path

import pytest

from blade_agent.host.resources.mcp_app_context import (
    MAX_CONTEXT_BYTES,
    MCPAppContextConflict,
    MCPAppContextError,
    MCPAppContextStore,
)

_SOURCE_A = "a" * 32
_SOURCE_B = "b" * 32


def _store(tmp_path: Path, *, known: set[str] | None = None) -> MCPAppContextStore:
    state = tmp_path / "state"
    lock = threading.Lock()
    allowed = known or {_SOURCE_A, _SOURCE_B}

    def mutate(_session_id: str, operation):
        with lock:
            return operation()

    def card(_session_id: str, source_id: str) -> dict[str, object]:
        if source_id not in allowed:
            raise ValueError("卡片不属于当前会话或未留档")
        return {
            "sourceId": source_id,
            "plugin": "mock-center",
            "serverAlias": f"server-{source_id[0]}",
        }

    return MCPAppContextStore(
        state_dir=lambda session_id: state / session_id,
        mutate_state=mutate,
        card=card,
    )


def test_first_update_persists_and_is_readable(tmp_path: Path) -> None:
    store = _store(tmp_path)

    record = store.update(
        "session-1",
        source_id=_SOURCE_A,
        request_id="req-1",
        expected_revision=None,
        content="当前筛选：legal/contracts",
    )

    assert record.revision.startswith("sha256:")
    assert record.plugin == "mock-center"
    assert record.server_alias == "server-a"
    assert store.get("session-1", _SOURCE_A) == record


def test_same_request_id_and_content_replays_without_second_write(tmp_path: Path) -> None:
    store = _store(tmp_path)
    first = store.update(
        "session-1",
        source_id=_SOURCE_A,
        request_id="req-1",
        expected_revision=None,
        content="v1",
    )

    replay = store.update(
        "session-1",
        source_id=_SOURCE_A,
        request_id="req-1",
        expected_revision=None,
        content="v1",
    )

    assert replay == first
    assert store.get("session-1", _SOURCE_A) == first


def test_same_request_id_different_content_is_rejected(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.update(
        "session-1",
        source_id=_SOURCE_A,
        request_id="req-1",
        expected_revision=None,
        content="v1",
    )

    with pytest.raises(MCPAppContextError):
        store.update(
            "session-1",
            source_id=_SOURCE_A,
            request_id="req-1",
            expected_revision=None,
            content="v2",
        )


def test_stale_expected_revision_conflicts(tmp_path: Path) -> None:
    store = _store(tmp_path)
    first = store.update(
        "session-1",
        source_id=_SOURCE_A,
        request_id="req-1",
        expected_revision=None,
        content="v1",
    )

    with pytest.raises(MCPAppContextConflict):
        store.update(
            "session-1",
            source_id=_SOURCE_A,
            request_id="req-2",
            expected_revision="sha256:stale",
            content="v2",
        )

    updated = store.update(
        "session-1",
        source_id=_SOURCE_A,
        request_id="req-3",
        expected_revision=first.revision,
        content="v2",
    )
    assert updated.content == "v2"


def test_oversized_and_empty_content_are_rejected(tmp_path: Path) -> None:
    store = _store(tmp_path)

    with pytest.raises(MCPAppContextError):
        store.update(
            "session-1",
            source_id=_SOURCE_A,
            request_id="req-1",
            expected_revision=None,
            content="x" * (MAX_CONTEXT_BYTES + 1),
        )
    with pytest.raises(MCPAppContextError):
        store.update(
            "session-1",
            source_id=_SOURCE_A,
            request_id="req-2",
            expected_revision=None,
            content="   ",
        )


def test_unknown_or_invalid_source_is_rejected(tmp_path: Path) -> None:
    store = _store(tmp_path, known={_SOURCE_A})

    with pytest.raises(ValueError):
        store.update(
            "session-1",
            source_id=_SOURCE_B,
            request_id="req-1",
            expected_revision=None,
            content="v1",
        )
    with pytest.raises(MCPAppContextError):
        store.update(
            "session-1",
            source_id="not-a-source",
            request_id="req-1",
            expected_revision=None,
            content="v1",
        )


def test_snapshot_is_sorted_and_keeps_provenance(tmp_path: Path) -> None:
    store = _store(tmp_path)
    store.update(
        "session-1",
        source_id=_SOURCE_B,
        request_id="req-b",
        expected_revision=None,
        content="B state",
    )
    store.update(
        "session-1",
        source_id=_SOURCE_A,
        request_id="req-a",
        expected_revision=None,
        content="A state",
    )

    snapshot = store.snapshot("session-1")

    assert snapshot.index(f'card="{_SOURCE_A}"') < snapshot.index(f'card="{_SOURCE_B}"')
    assert 'plugin="mock-center"' in snapshot
    assert 'server="server-a"' in snapshot
    assert "A state" in snapshot and "B state" in snapshot


def test_snapshot_is_empty_without_saved_state(tmp_path: Path) -> None:
    assert _store(tmp_path).snapshot("session-empty") == ""


def test_source_limit_rejects_new_card_without_hiding_saved_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("blade_agent.host.resources.mcp_app_context.MAX_SOURCES", 1)
    store = _store(tmp_path)
    first = store.update(
        "s1", source_id=_SOURCE_B, request_id="first",
        expected_revision=None, content="saved B",
    )
    with pytest.raises(MCPAppContextError, match="数量"):
        store.update(
            "s1", source_id=_SOURCE_A, request_id="overflow",
            expected_revision=None, content="new A",
        )
    assert store.get("s1", _SOURCE_A) is None
    assert "saved B" in store.snapshot("s1")
    store.update(
        "s1", source_id=_SOURCE_B, request_id="second",
        expected_revision=first.revision, content="updated B",
    )
    assert "updated B" in store.snapshot("s1")

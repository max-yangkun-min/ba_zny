from __future__ import annotations

import os
import threading
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path

import pytest

from blade_agent.host.sessions import manager as manager_module
from blade_agent.host.sessions.history import JsonlHistoryStore
from blade_agent.host.sessions.manager import SessionManager


def _seed(manager: SessionManager, session_id: str, text: str = "before") -> Path:
    path = manager.history_dir(session_id) / "session.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        '{"kind":"message","id":"m1","message":{"role":"user",'
        f'"content":"{text}"}}}}\n', encoding="utf-8",
    )
    return path


def _rewrite_same_stat(path: Path) -> None:
    before = path.stat()
    path.write_text(path.read_text().replace("before", "after!"))
    os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
    assert path.stat().st_size == before.st_size


def _start(function, *, name: str):
    future = Future()

    def run():
        try:
            future.set_result(function())
        except BaseException as error:
            future.set_exception(error)

    thread = threading.Thread(target=run, name=name, daemon=True)
    thread.start()
    return future, thread


@contextmanager
def _paused_read(manager, monkeypatch, *, loading=False):
    """Pause after real digest/load I/O, with bounded waits and safe teardown."""
    entered, release = threading.Event(), threading.Event()
    point = "JsonlHistoryStore" if loading else "history_content_digest"
    original = getattr(manager_module, point)
    paused = False

    def gate(*args, **kwargs):
        nonlocal paused
        result = original(*args, **kwargs)
        if threading.current_thread().name == "history-cache-reader" and not paused:
            paused = True
            entered.set()
            assert release.wait(5), "reader gate exceeded its bound"
        return result

    monkeypatch.setattr(manager_module, point, gate)
    future, thread = _start(lambda: manager.history_store("s"), name="history-cache-reader")
    try:
        assert entered.wait(5), "reader did not reach history I/O"
        yield future, release
    finally:
        release.set()
        thread.join(5)
        assert not thread.is_alive(), "reader failed to finish"


def _run_while_reader_paused(function, release):
    # Completing before release proves that history I/O does not hold a global
    # lock over unrelated reads, invalidation, or writer replacement.
    future, thread = _start(function, name="history-cache-mutator")
    try:
        return future.result(timeout=2)
    except BaseException:
        release.set()
        raise
    finally:
        thread.join(timeout=5)
        assert not thread.is_alive(), "competing operation failed to finish"


@pytest.mark.parametrize("change", ["invalidate", "count-eviction", "byte-eviction", "writer-reset"])
def test_history_cache_hit_survives_concurrent_removal(tmp_path, monkeypatch, change):
    manager = SessionManager(tmp_path / "workspace")
    path = _seed(manager, "s")
    old_writer = lambda *_args: {}  # noqa: E731
    new_writer = lambda *_args: {}  # noqa: E731
    manager.set_history_writer(old_writer)
    original = manager.history_store("s")
    if change == "count-eviction":
        assert manager._history_cache_max == 32
        for number in range(31):
            session_id = f"other-{number}"
            _seed(manager, session_id)
            manager.history_store(session_id)
    elif change == "byte-eviction":
        manager._history_cache_budget_bytes = path.stat().st_size + 1
    _seed(manager, "overflow")

    with _paused_read(manager, monkeypatch) as (future, release):
        def mutate():
            if change == "invalidate":
                _rewrite_same_stat(path)
                manager.invalidate_history_cache("s")
            elif change == "writer-reset":
                manager.set_history_writer(new_writer)
            else:
                manager.history_store("overflow")
            assert "s" not in manager._history_cache

        _run_while_reader_paused(mutate, release)
        release.set()
        refreshed = future.result(timeout=5)

    assert refreshed is not original
    expected = "after!" if change == "invalidate" else "before"
    assert refreshed.entries()[0]["message"]["content"] == expected
    assert refreshed._history_writer is (new_writer if change == "writer-reset" else old_writer)
    assert manager.history_store("s") is refreshed
    assert len(manager._history_cache) <= 32
    if change == "byte-eviction":
        assert sum(item[3] for item in manager._history_cache.values()) <= manager._history_cache_budget_bytes


@pytest.mark.parametrize("warm", [False, True], ids=["miss", "refresh"])
@pytest.mark.parametrize("change", ["invalidate", "writer-reset"])
def test_history_cache_does_not_publish_invalidated_inflight_load(tmp_path, monkeypatch, warm, change):
    manager = SessionManager(tmp_path / "workspace")
    path = _seed(manager, "s")
    old_writer = lambda *_args: {}  # noqa: E731
    new_writer = lambda *_args: {}  # noqa: E731
    manager.set_history_writer(old_writer)
    if warm:
        manager.history_store("s")
        # Force a refresh, then invalidate the already-loaded replacement below.
        path.write_text(path.read_text() + '\n')

    with _paused_read(manager, monkeypatch, loading=True) as (future, release):
        def mutate():
            _rewrite_same_stat(path)
            if change == "invalidate":
                manager.invalidate_history_cache("s")
            else:
                manager.set_history_writer(new_writer)

        _run_while_reader_paused(mutate, release)
        release.set()
        refreshed = future.result(timeout=5)

    assert refreshed.entries()[0]["message"]["content"] == "after!"
    assert refreshed._history_writer is (new_writer if change == "writer-reset" else old_writer)
    assert manager.history_store("s") is refreshed


def test_history_cache_allows_other_sessions_during_hit_io(tmp_path, monkeypatch):
    manager = SessionManager(tmp_path / "workspace")
    _seed(manager, "s")
    original = manager.history_store("s")
    _seed(manager, "other")
    with _paused_read(manager, monkeypatch) as (future, release):
        other = _run_while_reader_paused(lambda: manager.history_store("other"), release)
        assert other.entries()[0]["message"]["content"] == "before"
        release.set()
        assert future.result(timeout=5) is original


def test_history_cache_parallel_loads_keep_lru_caps(tmp_path, monkeypatch):
    manager = SessionManager(tmp_path / "workspace")
    manager._history_cache_max = 4
    for number in range(8):
        path = _seed(manager, f"s{number}")
    manager._history_cache_budget_bytes = path.stat().st_size * 3
    barrier = threading.Barrier(8, timeout=5)
    original = JsonlHistoryStore

    def load(*args, **kwargs):
        store = original(*args, **kwargs)
        barrier.wait()
        return store

    monkeypatch.setattr(manager_module, "JsonlHistoryStore", load)
    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = [pool.submit(manager.history_store, f"s{number}") for number in range(8)]
        stores = [future.result(timeout=5) for future in futures]
    assert all(store.entries()[0]["message"]["content"] == "before" for store in stores)
    assert len(manager._history_cache) == 3
    assert sum(item[3] for item in manager._history_cache.values()) <= manager._history_cache_budget_bytes

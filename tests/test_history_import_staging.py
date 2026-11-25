"""Bounded session import staging and caller-owned cleanup."""
from __future__ import annotations

import io
import json
import shutil
from pathlib import Path
from types import SimpleNamespace
import zipfile

import pytest
from fastapi import HTTPException

from blade_agent.host.sessions import SessionManager
from blade_agent.server.routes._session_import_export import (
    _SessionExportRoot,
    _collect_session_export_files,
    import_session_zip,
)


class _BoundedReader(io.BytesIO):
    def read(self, size=-1):
        assert 0 <= size <= shutil.COPY_BUFSIZE, "import requested an unbounded source read"
        return super().read(size)


def _manager(tmp_path):
    manager = SessionManager(tmp_path)
    manager.blade_meta_dir("s").mkdir(parents=True)
    return manager


@pytest.mark.parametrize("fail", [False, True])
def test_staging_streams_sources_and_cleans_after_response(tmp_path, fail):
    manager = _manager(tmp_path)
    paths = []

    def write(sid, operation, payload):
        assert (sid, operation) == ("s", "import")
        assert len(json.dumps(payload)) < 100
        path = manager.blade_meta_dir(sid) / payload["archive"]
        paths.append(path)
        assert path.stat().st_mode & 0o777 == 0o600
        with zipfile.ZipFile(path) as archive:
            assert archive.read("session.jsonl") == b"root"
            assert archive.read("subagents/agent-a.jsonl") == b"child"
            assert archive.read("tool-results/large.txt") == b"x" * (256 * 1024)
        if fail:
            raise OSError("writer failed")
        return {}

    manager.set_history_writer(write)
    def run():
        manager.import_history("s", _BoundedReader(b"root"),
            children={"agent-a.jsonl": _BoundedReader(b"child")},
            assets={"tool-results/large.txt": _BoundedReader(b"x" * (256 * 1024))})
    if fail:
        with pytest.raises(OSError, match="writer failed"):
            run()
    else:
        run()
    assert paths and not paths[0].exists()


def test_cleanup_error_does_not_replace_import_result(tmp_path, monkeypatch):
    manager = _manager(tmp_path)
    manager.set_history_writer(lambda *_: {})
    original = Path.unlink
    def unlink(path, *args, **kwargs):
        if path.name.startswith(".history-import-"):
            raise PermissionError("reader still owns source")
        return original(path, *args, **kwargs)
    monkeypatch.setattr(Path, "unlink", unlink)
    manager.import_history("s", io.BytesIO(b"root"))
    stage, = manager.blade_meta_dir("s").glob(".history-import-*")
    assert stage.is_file()
    original(stage)


def test_stage_creation_failure_does_not_remove_existing_file(tmp_path, monkeypatch):
    manager = _manager(tmp_path)
    manager.set_history_writer(lambda *_: pytest.fail("writer must not run"))
    from blade_agent.host.sessions import manager as module
    class FixedUUID:
        hex = "0" * 32
    monkeypatch.setattr(module, "uuid4", FixedUUID)
    stage = manager.blade_meta_dir("s") / f".history-import-{'0' * 32}.zip"
    stage.write_bytes(b"existing")
    with pytest.raises(FileExistsError):
        manager.import_history("s", io.BytesIO(b"root"))
    assert stage.read_bytes() == b"existing"


def test_49mib_zip_import_streams_history(tmp_path):
    manager = _manager(tmp_path / "sessions")
    input_path = tmp_path / "input.zip"
    chunk = b"x" * (1 << 20)
    with zipfile.ZipFile(input_path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("original/.blade/history/session.jsonl", '{"kind":"session_header","id":"old"}\n')
        archive.writestr("original/.blade/history/subagents/agent-a.jsonl", "child")
        with archive.open("original/.blade/history/tool-results/large.txt", "w", force_zip64=True) as part:
            for _ in range(49):
                part.write(chunk)
        archive.writestr("original/.blade/.history-import-old.zip", "not persistent")
    assert input_path.stat().st_size < 100_000
    calls = []
    def write(sid, operation, payload):
        calls.append(payload)
        assert len(json.dumps(payload)) < 100
        stage = manager.blade_meta_dir(sid) / payload["archive"]
        with zipfile.ZipFile(stage) as archive:
            assert archive.getinfo("tool-results/large.txt").file_size == 49 << 20
            with archive.open("tool-results/large.txt") as source:
                for _ in range(49):
                    assert source.read(len(chunk)) == chunk
                assert source.read(1) == b""
            assert archive.read("subagents/agent-a.jsonl") == b"child"
        return {}
    manager.set_history_writer(write)
    class Engine:
        session_manager = manager
        def create_session(self, *_args, **_kwargs):
            return "s"
        def get_session_sandbox(self, _sid):
            return tmp_path / "workspace"
    result = import_session_zip(Engine(), input_path, user_id="user")
    assert result == {"session_id": "s"}
    assert len(calls) == 1
    assert not list(manager.blade_meta_dir("s").glob(".history-import-*"))


def test_stages_excluded_only_from_metadata_export(tmp_path):
    stage = tmp_path / ".history-import-private.zip"
    stage.write_bytes(b"temporary")
    assert _collect_session_export_files(_SessionExportRoot(tmp_path, "s/.blade")) == []
    assert _collect_session_export_files(_SessionExportRoot(tmp_path, "s")) == [stage]


def test_source_read_failure_cleans_stage_without_rpc(tmp_path):
    manager = _manager(tmp_path)
    manager.set_history_writer(lambda *_: pytest.fail("writer must not run"))
    class BrokenReader(io.BytesIO):
        def read(self, size=-1):
            raise OSError("archive read failed")
    with pytest.raises(OSError, match="archive read failed"):
        manager.import_history("s", BrokenReader(b"root"))
    assert not list(manager.blade_meta_dir("s").glob(".history-import-*"))


@pytest.mark.parametrize("has_root", [False, True])
def test_history_selection_keeps_root_absent_and_duplicate_semantics(tmp_path, has_root):
    manager = _manager(tmp_path / "sessions")
    path = tmp_path / "input.zip"
    with zipfile.ZipFile(path, "w") as archive:
        if has_root:
            archive.writestr("old/.blade/history/session.jsonl", "root")
        archive.writestr("old/.blade/history/tool-results/a", "first")
        with pytest.warns(UserWarning, match="Duplicate name"):
            archive.writestr("old/.blade/history/tool-results/a", "last")
    calls = []
    def write(sid, _operation, payload):
        calls.append(payload)
        with zipfile.ZipFile(manager.blade_meta_dir(sid) / payload["archive"]) as archive:
            assert archive.read("tool-results/a") == b"last"
        return {}
    manager.set_history_writer(write)
    class Engine:
        session_manager = manager
        def create_session(self, *_args, **_kwargs):
            return "s"
        def get_session_sandbox(self, _sid):
            return tmp_path / "workspace"
    import_session_zip(Engine(), path, user_id="user")
    assert len(calls) == int(has_root)
    assert not list(manager.blade_meta_dir("s").glob(".history-import-*"))


def test_history_writer_failure_is_not_reported_as_extraction_failure(tmp_path):
    manager = _manager(tmp_path / "sessions")
    path = tmp_path / "input.zip"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("old/.blade/history/session.jsonl", "root")

    deleted = []

    def write(session_id, operation, _payload):
        if operation == "delete":
            deleted.append(session_id)
            return {"deleted": True}
        raise RuntimeError("private writer diagnostic")

    manager.set_history_writer(write)

    class Engine:
        session_manager = manager

        def create_session(self, *_args, **_kwargs):
            return "s"

        def get_session_sandbox(self, _sid):
            return tmp_path / "workspace"

    with pytest.raises(HTTPException) as caught:
        import_session_zip(Engine(), path, user_id="user")

    assert caught.value.status_code == 500
    assert caught.value.detail == "导入会话失败"
    assert deleted == ["s"]


@pytest.mark.parametrize(
    ("member", "detail"),
    [
        ("old//invalid.txt", "zip 包含非法路径"),
        ("old/.blade/history/subagents/invalid.jsonl", "zip 包含非法子会话历史路径"),
    ],
    ids=["archive-path", "child-history-path"],
)
def test_import_rejects_invalid_archive_paths(tmp_path, monkeypatch, member, detail):
    path = tmp_path / "input.zip"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("old/partial.txt", "written before the invalid entry")
        archive.writestr(member, "invalid entry")
    deleted = []
    manager = _manager(tmp_path / "sessions")
    workspace = tmp_path / "workspace"
    monkeypatch.setattr(manager, "default_workspace_for_session", lambda _sid: workspace)

    def write(session_id, operation, _payload):
        assert operation == "delete"
        deleted.append(session_id)
        return {"deleted": True}

    manager.set_history_writer(write)
    engine = SimpleNamespace(
        session_manager=manager,
        create_session=lambda *_args, **_kwargs: "s",
        get_session_sandbox=lambda _sid: workspace,
    )

    with pytest.raises(HTTPException) as caught:
        import_session_zip(engine, path, user_id="user")

    assert (caught.value.status_code, caught.value.detail) == (400, detail)
    assert deleted == ["s"]
    assert not workspace.exists()


def test_zip_import_ignores_transient_history_artifacts(tmp_path):
    manager = _manager(tmp_path / "sessions")
    path = tmp_path / "input.zip"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("old/.blade/history/session.jsonl", '{"kind":"session_header","id":"old"}\n')
        archive.writestr("old/.blade/history/window-checkpoint.json", "{}")
        archive.writestr("old/.blade/history/.storage-compact-123", "tmp")
        archive.writestr("old/.blade/history/.storage-compact-123.original", "bak")
        archive.writestr("old/.blade/history/.session.jsonl.lock", "lock")
        archive.writestr("old/.blade/history/tool-results/.asset-abc.tmp", "tmp")
        archive.writestr("old/.blade/history/run-spec-fields/.asset-abc.tmp", "tmp")
        archive.writestr("old/.blade/history/media/.image-abc.tmp", "tmp")
        archive.writestr("old/.blade/history/tool-results/valid.txt", "ok")

    staged_names: list[str] = []

    def write(sid, _operation, payload):
        with zipfile.ZipFile(manager.blade_meta_dir(sid) / payload["archive"]) as staged:
            staged_names.extend(staged.namelist())
        return {}

    manager.set_history_writer(write)
    engine = SimpleNamespace(
        session_manager=manager,
        create_session=lambda *_args, **_kwargs: "s",
        get_session_sandbox=lambda _sid: tmp_path / "workspace",
    )
    assert import_session_zip(engine, path, user_id="user") == {"session_id": "s"}
    assert sorted(staged_names) == ["session.jsonl", "tool-results/valid.txt"]


def test_pin_export_history_closes_and_validates_tool_results(tmp_path):
    import hashlib
    from blade_agent.server.routes._session_import_export import _pin_export_history

    meta = tmp_path / ".blade"
    history = meta / "history"
    (history / "subagents").mkdir(parents=True)
    (history / "tool-results").mkdir(parents=True)
    root_log = history / "session.jsonl"
    child_log = history / "subagents" / "agent-qa.jsonl"
    body = "tool output\n" * 200
    digest = hashlib.sha256(body.encode("utf-8")).hexdigest()
    asset_name = f"{digest}.txt"
    asset_path = history / "tool-results" / asset_name
    asset_path.write_text(body, encoding="utf-8")

    root_log.write_text('{"kind":"session_header","id":"s1"}\n', encoding="utf-8")
    child_log.write_text(
        json.dumps({"kind": "message", "id": "m1", "message": {"role": "tool", "content": f"__FILE__:{asset_name}"}})
        + "\n",
        encoding="utf-8",
    )

    files = [root_log, child_log]
    snapshots = _pin_export_history([(_SessionExportRoot(meta, "p/sessions/s1/.blade"), files)])
    try:
        assert asset_path in files
        assert snapshots[asset_path].read() == body.encode("utf-8")
    finally:
        for snap in snapshots.values():
            snap.close()

    # Corrupt digest must fail export pinning
    asset_path.write_text("tampered", encoding="utf-8")
    with pytest.raises(ValueError, match="digest"):
        _pin_export_history([(_SessionExportRoot(meta, "p/sessions/s1/.blade"), [root_log, child_log])])

    # Missing tool result referenced by subagent must fail export pinning
    asset_path.unlink()
    with pytest.raises(FileNotFoundError):
        _pin_export_history([(_SessionExportRoot(meta, "p/sessions/s1/.blade"), [root_log, child_log])])


def test_project_name_forbids_slashes():
    from blade_agent.server.routes.agent_board import _validate_project_name

    assert _validate_project_name(" 财务分析项目 ") == "财务分析项目"
    for bad in ("QA import/export", r"QA\export"):
        with pytest.raises(HTTPException) as caught:
            _validate_project_name(bad)
        assert caught.value.status_code == 400

from __future__ import annotations

import io
import os
import tarfile
import time
from types import SimpleNamespace

import pytest
from fastapi import HTTPException, UploadFile

from blade_agent.host.agent_board.models import AgentBoardSession
from blade_agent.server.routes import _project_import_export as archive


def _upload(*, extra: bool = False, original_path: str = "/root/demo") -> UploadFile:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tf:
        archive._add_json_to_tar(
            tf,
            {
                "version": 1,
                "project": {"name": "demo", "workspace_path": original_path},
            },
            "export/manifest.json",
        )
        archive._add_json_to_tar(tf, [], "export/tasks.json")
        data = b"restored"
        for name in (
            ("export/project_files/new.txt", "export/workspace_files/0/data.txt")
            if extra
            else ("export/project_files/new.txt",)
        ):
            member = tarfile.TarInfo(name)
            member.size = len(data)
            tf.addfile(member, io.BytesIO(data))
    buffer.seek(0)
    return UploadFile(buffer, filename="project.tar.gz")


@pytest.mark.parametrize(
    "limit",
    [
        "_MAX_ARCHIVE_BYTES",
        "_MAX_EXPANDED_BYTES",
        "_MAX_ARCHIVE_MEMBERS",
        "_MAX_METADATA_BYTES",
    ],
)
@pytest.mark.parametrize("operation", ["preview", "import"])
def test_project_archive_limits_before_writes(
    tmp_path, monkeypatch, limit, operation
) -> None:
    monkeypatch.setattr(archive, limit, 1)
    upload = _upload()
    try:
        with pytest.raises(HTTPException) as error:
            if operation == "preview":
                archive.preview_project_import(upload)
            else:
                archive.import_project(
                    None, None, upload, "/root/demo", "u1", lambda _: tmp_path
                )
        assert error.value.status_code == 413
        assert list(tmp_path.iterdir()) == []
        assert upload.file.tell() == 0
    finally:
        upload.file.close()


def test_invalid_extra_directory_rejected_before_creating_project(tmp_path) -> None:
    upload = _upload(extra=True)
    try:
        with pytest.raises(HTTPException) as error:
            archive.import_project(
                None,
                None,
                upload,
                "/root/demo",
                "u1",
                lambda _: tmp_path,
                {"0": "/invalid"},
            )
        assert error.value.status_code == 400
        assert list(tmp_path.iterdir()) == []
    finally:
        upload.file.close()


def test_file_failure_undoes_new_project_and_files(tmp_path, monkeypatch) -> None:
    upload = _upload(extra=True)
    deleted = []
    store = SimpleNamespace(
        create=lambda **kwargs: SimpleNamespace(id=7),
        delete_for_user=lambda *args: deleted.append(args),
    )
    real_extract = archive._extract_tar_dir

    def fail_extra(tf, prefix, target, **kwargs):
        real_extract(tf, prefix, target, **kwargs)
        if "workspace_files" in prefix:
            raise OSError("injected write failure")

    monkeypatch.setattr(archive, "_extract_tar_dir", fail_extra)
    try:
        with pytest.raises(OSError, match="injected write failure"):
            archive.import_project(
                None, store, upload, "/root/demo", "u1", lambda _: tmp_path
            )
        assert deleted == [(7, "u1")]
        assert list(tmp_path.iterdir()) == []
    finally:
        upload.file.close()


def test_export_sweep_survives_lost_tokens_and_preserves_active_files(
    tmp_path, monkeypatch
) -> None:
    monkeypatch.setattr(archive, "_export_dir", lambda: tmp_path)
    names = [
        "blade_export_expired.tar.gz",
        "blade_export_new.tar.gz",
        "blade_export_orphan.partial",
        "blade_export_active.partial",
        "unrelated.txt",
    ]
    paths = {name: tmp_path / name for name in names}
    for path in paths.values():
        path.write_bytes(b"archive")
    expired = time.time() - archive._TOKEN_TTL_SECONDS - 1
    for name in names:
        if name != "blade_export_new.tar.gz":
            os.utime(paths[name], (expired, expired))
    with paths["blade_export_active.partial"].open("r+b") as active:
        assert archive._try_lock_export(active)
        archive.sweep_project_exports()
        assert active.read() == b"archive"
    assert {p.name for p in tmp_path.iterdir()} == {
        "blade_export_new.tar.gz",
        "blade_export_active.partial",
        "unrelated.txt",
    }
    archive.sweep_project_exports()
    assert not paths["blade_export_active.partial"].exists()


@pytest.mark.parametrize("content", [b"not gzip", b"\x1f\x8b\x08\x00"])
def test_malformed_project_archive_returns_bad_request(content) -> None:
    with pytest.raises(HTTPException) as error:
        archive.preview_project_import(UploadFile(io.BytesIO(content)))
    assert error.value.status_code == 400


def test_hidden_pax_metadata_is_bounded_before_reading_body(monkeypatch) -> None:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz", format=tarfile.PAX_FORMAT) as tf:
        member = tarfile.TarInfo("export/project_files/main.txt")
        member.pax_headers = {"comment": "x" * 1024}
        tf.addfile(member)
    payload = buffer.getvalue()

    monkeypatch.setattr(archive, "_MAX_METADATA_BYTES", 32)
    with pytest.raises(HTTPException) as error:
        archive.preview_project_import(UploadFile(io.BytesIO(payload)))
    assert error.value.status_code == 413, repr(error.value.__cause__)


def test_invalid_manifest_shape_returns_bad_request() -> None:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tf:
        archive._add_json_to_tar(tf, {"project": []}, "export/manifest.json")
    with pytest.raises(HTTPException) as error:
        archive.preview_project_import(UploadFile(buffer))
    assert error.value.status_code == 400


@pytest.mark.parametrize("builtin_session", [False, True])
def test_export_publishes_complete_archive_after_packaging(
    tmp_path, monkeypatch, builtin_session
) -> None:
    import json
    import queue

    export_dir = tmp_path / "exports"
    project_dir = tmp_path / "demo"
    project_dir.mkdir()
    (project_dir / "main.txt").write_text("exported", encoding="utf-8")
    monkeypatch.setattr(archive, "_export_dir", lambda: export_dir)
    monkeypatch.setattr(archive, "_token_store", {})
    project = SimpleNamespace(
        id=7,
        user_id="u1",
        name="demo",
        description="",
        workspace_path="/root/demo",
        create_mode="local",
    )
    store = SimpleNamespace(
        **{
            name: lambda _: []
            for name in (
                "list_sessions",
                "list_agent_configs",
                "list_tasks",
                "list_all_task_events",
            )
        }
    )
    engine = None
    if builtin_session:
        session_meta = tmp_path / "session" / ".blade"
        session_meta.mkdir(parents=True)
        setup = session_meta / "session-setup.json"
        setup.write_text("{}", encoding="utf-8")
        skill_root = tmp_path / "skills"
        skill_root.mkdir()
        (skill_root / "fixture.md").write_text("skill", encoding="utf-8")
        store.list_sessions = lambda _: [
            AgentBoardSession(1, 7, "session", "coding", "", "app-dev", "default", "")
        ]
        engine = SimpleNamespace(
            session_manager=SimpleNamespace(blade_meta_dir=lambda _: session_meta),
            get_session_solution_snapshot=lambda _: SimpleNamespace(
                solution_identity=SimpleNamespace(
                    source_ref=archive.BuiltinSolutionRef(name="app-dev"),
                ),
                skill_snapshot_root=skill_root,
            ),
        )
    events = queue.Queue()
    archive._export_in_thread(
        engine, store, project, builtin_session, [], lambda _: tmp_path, events
    )
    messages = []
    while (item := events.get_nowait()) is not archive._SENTINEL:
        messages.append(item)
    done = next(event for event in messages if event.startswith("event: done"))
    metadata = json.loads(done.split("data: ", 1)[1])
    path, filename = archive._consume_download(metadata["download_token"])
    assert metadata["filename"] == filename == "demo.BASW.tar.gz"
    assert path.parent == export_dir
    assert path.stat().st_size == metadata["size_bytes"]
    assert list(export_dir.glob("*.partial")) == []
    with tarfile.open(path, "r:gz") as tf:
        assert (
            tf.extractfile("demo-export/project_files/main.txt").read() == b"exported"
        )
        if builtin_session:
            assert any(name.endswith("/session-setup.json") for name in tf.getnames())
            assert any(name.endswith("/fixture.md") for name in tf.getnames())


def test_pax_file_size_override_obeys_expanded_limit(monkeypatch) -> None:
    import gzip

    member = tarfile.TarInfo("export/project_files/large.bin")
    member.pax_headers = {"size": "1000000"}
    payload = gzip.compress(member.tobuf(format=tarfile.PAX_FORMAT))
    monkeypatch.setattr(archive, "_MAX_EXPANDED_BYTES", 2048)
    with pytest.raises(HTTPException) as error:
        archive.preview_project_import(UploadFile(io.BytesIO(payload)))
    assert error.value.status_code == 413


def test_failed_rollback_keeps_original_file_backup(
    tmp_path, monkeypatch, caplog
) -> None:
    target = tmp_path / "demo"
    target.mkdir()
    original = target / "new.txt"
    original.write_text("original", encoding="utf-8")
    real_copy = archive.shutil.copy2
    real_temp_dir = archive.tempfile.mkdtemp

    def copy(source, dest):
        if str(source).startswith(str(tmp_path / "backup-")):
            raise OSError("injected restore failure")
        return real_copy(source, dest)

    def fail_extra(*args, **kwargs):
        raise OSError("injected extra directory failure")

    real_extract = archive._extract_tar_dir

    def extract(tf, prefix, dest, **kwargs):
        if "workspace_files" in prefix:
            fail_extra()
        return real_extract(tf, prefix, dest, **kwargs)

    monkeypatch.setattr(archive.shutil, "copy2", copy)
    monkeypatch.setattr(archive, "_extract_tar_dir", extract)
    monkeypatch.setattr(
        archive.tempfile,
        "mkdtemp",
        lambda **kwargs: real_temp_dir(prefix="backup-", dir=tmp_path),
    )
    store = SimpleNamespace(
        create=lambda **kwargs: SimpleNamespace(id=7),
        delete_for_user=lambda *args: True,
    )
    upload = _upload(extra=True)
    try:
        with pytest.raises(OSError, match="injected restore failure"):
            archive.import_project(
                None, store, upload, "/root/demo", "u1", lambda _: tmp_path
            )
        backups = list(tmp_path.glob("backup-*/*"))
        assert len(backups) == 1
        assert backups[0].read_text(encoding="utf-8") == "original"
        assert "原文件备份保留在" in caplog.text
    finally:
        upload.file.close()


def test_pax_sparse_archive_rejected_before_reading_sparse_map() -> None:
    import gzip

    member = tarfile.TarInfo("export/project_files/sparse.bin")
    member.pax_headers = {"GNU.sparse.major": "1", "GNU.sparse.minor": "0"}
    payload = gzip.compress(member.tobuf(format=tarfile.PAX_FORMAT))
    with pytest.raises(HTTPException) as error:
        archive.preview_project_import(UploadFile(io.BytesIO(payload)))
    assert error.value.status_code == 400
    assert error.value.detail == "项目归档不支持稀疏文件"


@pytest.mark.parametrize("pax", [False, True], ids=["raw-header", "pax-size"])
def test_negative_extension_size_cannot_request_unbounded_read(pax) -> None:
    import gzip

    member = tarfile.TarInfo("long-name")
    if pax:
        member.pax_headers = {"size": "-512"}
        header = member.tobuf(format=tarfile.PAX_FORMAT)
    else:
        member.type = tarfile.GNUTYPE_LONGNAME
        member.size = -512
        header = member.tobuf(format=tarfile.GNU_FORMAT)
    payload = gzip.compress(header + bytes(1024))
    with pytest.raises(HTTPException) as error:
        archive.preview_project_import(UploadFile(io.BytesIO(payload)))
    assert error.value.status_code == 400
    if not pax:
        assert error.value.detail == "归档文件大小无效"


@pytest.mark.parametrize("destination", ["/root", "/root/demo/../.blade", "/root/.agents/skills", "/root/alias"])
def test_platform_directory_is_not_an_import_destination(tmp_path, destination) -> None:
    (tmp_path / ".blade").mkdir()
    (tmp_path / "alias").symlink_to(".blade", target_is_directory=True)
    with _upload().file as file:
        with pytest.raises(HTTPException, match="平台运行目录") as error:
            archive.import_project(
                None, None, UploadFile(file), destination, "u1", lambda _: tmp_path,
            )
    assert error.value.status_code == 400
    assert not (tmp_path / "demo").exists()


@pytest.mark.parametrize("kind", [tarfile.SYMTYPE, tarfile.LNKTYPE])
def test_tar_preflight_rejects_link_members(kind) -> None:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tf:
        archive._add_json_to_tar(tf, {"version": 1}, "manifest.json")
        member = tarfile.TarInfo("project_files/link")
        member.type = kind
        member.linkname = "ordinary-file"
        tf.addfile(member)
    buffer.seek(0)
    with pytest.raises(HTTPException, match="不支持的文件类型"):
        archive.preview_project_import(UploadFile(buffer))


def test_project_export_and_import_filter_only_generated_runtime_files(tmp_path) -> None:
    source = tmp_path / "source"
    for name in (".blade/config", ".agents/skill", ".pb/db", "pb_data/db",
                 "deploy/app-demo-123abc.zip", "deploy/app-design.zip"):
        path = source / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(name)
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tf:
        result = archive._add_dir_to_tar(tf, source, "project_files")
    assert result.file_count == archive._count_files(source) == 1
    assert len(result.pruned_dirs) == 5
    # Old bundles can contain files that the export now omits.
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tf:
        tf.add(source, arcname="project_files")
    buffer.seek(0)
    target = tmp_path / "target"
    with tarfile.open(fileobj=buffer) as tf:
        archive._extract_tar_dir(tf, "project_files/", target, project_files=True)
    assert [path.relative_to(target).as_posix() for path in target.rglob("*") if path.is_file()] == [
        "deploy/app-design.zip"
    ]


def test_project_session_archive_pins_history_and_imports_through_writer(tmp_path) -> None:
    meta = tmp_path / ".blade"
    entries = {
        "history/session.jsonl": b'{"kind":"session_header","id":"old"}\n{"partial":',
        "history/subagents/agent-worker.jsonl": b'{"kind":"session_header","id":"worker"}\n',
        "history/media/picture.png": b"image",
        "history/.writer.lock": b"lock",
        "history/trace/request.json": b"trace",
        ".history-import-stale.zip": b"temporary",
        "preview/index.html": b"preview",
    }
    for relative, content in entries.items():
        path = meta / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
    buffer = io.BytesIO()
    prefix = "sessions/old/"
    with tarfile.open(fileobj=buffer, mode="w:gz") as tf:
        archive._add_session_history_to_tar(tf, meta, f"{prefix}.blade")

    def import_history(session_id, history, *, children, assets):
        assert session_id == "new"
        assert history.read() == b'{"kind":"session_header","id":"old"}\n'
        assert {key: stream.read() for key, stream in children.items()} == {
            "agent-worker.jsonl": entries["history/subagents/agent-worker.jsonl"]
        }
        assert {key: stream.read() for key, stream in assets.items()} == {"media/picture.png": b"image"}
        called.append(True)

    called = []
    engine = SimpleNamespace(session_manager=SimpleNamespace(import_history=import_history))
    buffer.seek(0)
    with tarfile.open(fileobj=buffer) as tf:
        assert sorted(tf.getnames()) == sorted(
            f"{prefix}.blade/{relative}" for relative in list(entries)[:3]
        )
        archive._import_session_history(engine, tf, prefix, "new")
    assert called == [True]


def test_root_legacy_project_can_preview_and_import_to_new_directory(tmp_path) -> None:
    upload = _upload(extra=True, original_path="/root")
    preview = archive.preview_project_import(upload, tmp_path)
    assert preview["original_dir_path"] == "/root"
    assert preview["workspace_paths"] == ["/root/0"]

    store = SimpleNamespace(create=lambda **kwargs: SimpleNamespace(id=7))
    result = archive.import_project(
        None, store, upload, "/root/restored", "u1", lambda _: tmp_path
    )
    assert result["project_id"] == 7
    assert (tmp_path / "restored" / "new.txt").read_bytes() == b"restored"


def test_preview_rejects_extra_default_resolving_to_platform_state(tmp_path) -> None:
    (tmp_path / ".blade").mkdir()
    (tmp_path / "0").symlink_to(".blade", target_is_directory=True)
    with pytest.raises(HTTPException, match="平台运行目录"):
        archive.preview_project_import(_upload(extra=True, original_path="/root"), tmp_path)

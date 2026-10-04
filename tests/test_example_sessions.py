from __future__ import annotations

import pytest

import json
import os
import threading
import zipfile
from pathlib import Path
from types import SimpleNamespace

from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.host.example_sessions import (
    EXAMPLES_IMPORTED_AT_KEY,
    ensure_user_examples_imported,
    parse_example_paths,
)
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_engine, get_user_db


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _auth(user_id: str = "u1") -> dict[str, str]:
    _ensure_user(user_id)
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    skill_env_keys = ("BLADE_SKILL_PATHS", "SKILLS_PATH", "BLADE_SKILL_DOWNLOAD_CACHE")
    old_env = {key: os.environ.get(key) for key in skill_env_keys}
    for key in skill_env_keys:
        os.environ.pop(key, None)
    try:
        app = create_app(workspace=workspace)
    finally:
        for key, value in old_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
    return TestClient(app)


def _ensure_examples(client: TestClient):
    from blade_agent.server import service_auth
    _ensure_user()
    key = service_auth._load_or_create_key()
    return client.post("/internal/examples/ensure",json={"user_id":"u1"},headers={"Authorization":"Bearer "+key.hex()})


def _ensure_user(user_id: str = "u1") -> None:
    user_db = get_user_db()
    if user_db.get_by_id(user_id) is None:
        user_db.ensure_casdoor_user(user_id, f"user-{user_id}")


def _write_example_zip(path: Path, *, label: str) -> None:
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(f"{label}/workspace/example.txt", label)
        zf.writestr(
            f"{label}/session_metadata.json",
            json.dumps({"intent": label}, ensure_ascii=False),
        )


class _FakeUserDb:
    def __init__(self) -> None:
        self.preferences: dict[tuple[str, str], str] = {}

    def get_preference(self, user_id: str, key: str) -> str | None:
        return self.preferences.get((user_id, key))

    def set_preference(self, user_id: str, key: str, value: str) -> None:
        self.preferences[(user_id, key)] = value


class _FakeEngine:
    def __init__(self, intent: str) -> None:
        self.session = SimpleNamespace(intent=intent)
        self.examples: list[tuple[str, bool]] = []
        self.pinned: list[tuple[str, bool]] = []
        self.renamed: list[tuple[str, str]] = []

    def get_session(self, session_id: str):
        return self.session

    def rename_session(self, session_id: str, intent: str):
        self.renamed.append((session_id, intent))
        self.session.intent = intent
        return self.session

    def set_session_example(self, session_id: str, is_example: bool):
        self.examples.append((session_id, is_example))
        return self.session

    def set_session_pinned(self, session_id: str, pinned: bool):
        self.pinned.append((session_id, pinned))
        return self.session


def test_parse_paths_handles_pathsep_and_missing_var(tmp_path: Path) -> None:
    first = tmp_path / "first.zip"
    second = tmp_path / "second.zip"

    assert parse_example_paths(None) == []
    assert parse_example_paths("") == []
    assert parse_example_paths(f"{first}{os.pathsep}{second}") == [first, second]


def test_first_call_imports_and_pins(tmp_path: Path, monkeypatch) -> None:
    example_zip = tmp_path / "example.zip"
    _write_example_zip(example_zip, label="example")
    monkeypatch.setenv("BLADE_EXAMPLE_SESSION_PATHS", str(example_zip))

    client = _make_client(tmp_path)
    response = _ensure_examples(client)

    assert response.status_code == 200
    items = get_engine().session_manager.index.list(user_id="u1")
    assert len(items) == 1
    assert items[0].is_pinned is True
    assert items[0].is_example is True
    assert items[0].intent == "example"
    assert get_user_db().get_preference("u1", EXAMPLES_IMPORTED_AT_KEY)


def test_second_call_short_circuits(tmp_path: Path, monkeypatch) -> None:
    first_zip = tmp_path / "first.zip"
    second_zip = tmp_path / "second.zip"
    _write_example_zip(first_zip, label="first")
    _write_example_zip(second_zip, label="second")
    monkeypatch.setenv("BLADE_EXAMPLE_SESSION_PATHS", str(first_zip))

    client = _make_client(tmp_path)
    first_response = _ensure_examples(client)
    assert first_response.status_code == 200

    monkeypatch.setenv("BLADE_EXAMPLE_SESSION_PATHS", str(second_zip))
    second_response = _ensure_examples(client)

    assert second_response.status_code == 200
    assert get_engine().session_manager.index.count(user_id="u1") == 1


def test_missing_zip_logged_and_skipped(tmp_path: Path, monkeypatch, caplog) -> None:
    missing_zip = tmp_path / "missing.zip"
    valid_zip = tmp_path / "valid.zip"
    _write_example_zip(valid_zip, label="valid")
    monkeypatch.setenv(
        "BLADE_EXAMPLE_SESSION_PATHS",
        f"{missing_zip}{os.pathsep}{valid_zip}",
    )

    client = _make_client(tmp_path)
    response = _ensure_examples(client)

    assert response.status_code == 200
    assert get_engine().session_manager.index.count(user_id="u1") == 1
    assert "example session zip not found" in caplog.text


def test_partial_failure_still_writes_marker(tmp_path: Path, monkeypatch, caplog) -> None:
    bad_zip = tmp_path / "bad.zip"
    valid_zip = tmp_path / "valid.zip"
    bad_zip.write_text("not a zip", encoding="utf-8")
    _write_example_zip(valid_zip, label="valid")
    monkeypatch.setenv(
        "BLADE_EXAMPLE_SESSION_PATHS",
        f"{bad_zip}{os.pathsep}{valid_zip}",
    )

    client = _make_client(tmp_path)
    response = _ensure_examples(client)

    assert response.status_code == 200
    assert get_engine().session_manager.index.count(user_id="u1") == 1
    assert get_user_db().get_preference("u1", EXAMPLES_IMPORTED_AT_KEY)
    assert "failed to import example session" in caplog.text


def test_imported_examples_are_tagged(tmp_path: Path) -> None:
    example_zip = tmp_path / "example.zip"
    example_zip.write_text("zip content", encoding="utf-8")
    engine = _FakeEngine("业务分析")
    engine._workspace = tmp_path

    ensure_user_examples_imported(
        user_id="u1",
        engine=engine,
        user_db=_FakeUserDb(),
        env_value=str(example_zip),
        import_session_zip=lambda _engine, _path, *, user_id, name=None: {
            "session_id": "s1"
        },
    )

    assert engine.session.intent == "业务分析"
    assert engine.renamed == []
    assert engine.examples == [("s1", True)]
    assert engine.pinned == [("s1", True)]


def test_imported_example_falls_back_to_filename_when_intent_missing(tmp_path: Path) -> None:
    example_zip = tmp_path / "deploy-q2-demo.zip"
    example_zip.write_text("zip content", encoding="utf-8")
    engine = _FakeEngine("")
    engine._workspace = tmp_path

    ensure_user_examples_imported(
        user_id="u1",
        engine=engine,
        user_db=_FakeUserDb(),
        env_value=str(example_zip),
        import_session_zip=lambda _engine, _path, *, user_id, name=None: {
            "session_id": "s1"
        },
    )

    assert engine.renamed == [("s1", "deploy-q2-demo")]
    assert engine.session.intent == "deploy-q2-demo"


def test_concurrent_calls_import_examples_once(tmp_path: Path) -> None:
    example_zip = tmp_path / "example.zip"
    example_zip.write_text("zip content", encoding="utf-8")
    user_db = _FakeUserDb()
    engine = _FakeEngine("业务分析")
    engine._workspace = tmp_path
    first_import_started = threading.Event()
    release_first_import = threading.Event()
    imported_paths: list[Path] = []

    def import_session_zip(_engine, path, *, user_id, name=None):
        imported_paths.append(path)
        first_import_started.set()
        release_first_import.wait(timeout=5)
        return {"session_id": f"s{len(imported_paths)}"}

    first = threading.Thread(
        target=ensure_user_examples_imported,
        kwargs={
            "user_id": "u1",
            "engine": engine,
            "user_db": user_db,
            "env_value": str(example_zip),
            "import_session_zip": import_session_zip,
        },
    )
    second = threading.Thread(
        target=ensure_user_examples_imported,
        kwargs={
            "user_id": "u1",
            "engine": engine,
            "user_db": user_db,
            "env_value": str(example_zip),
            "import_session_zip": import_session_zip,
        },
    )

    first.start()
    assert first_import_started.wait(timeout=5)
    second.start()
    release_first_import.set()
    first.join(timeout=5)
    second.join(timeout=5)

    assert not first.is_alive()
    assert not second.is_alive()
    assert imported_paths == [example_zip]
    assert user_db.get_preference("u1", EXAMPLES_IMPORTED_AT_KEY)


def test_http_import_route_behavior_unchanged(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("BLADE_EXAMPLE_SESSION_PATHS", raising=False)
    example_zip = tmp_path / "manual.zip"
    _write_example_zip(example_zip, label="manual")

    client = _make_client(tmp_path)
    with example_zip.open("rb") as file_obj:
        response = client.post(
            "/api/sessions/import",
            files={"file": ("manual.zip", file_obj, "application/zip")},
            data={"name": "手动导入"},
            headers=_auth(),
        )

    assert response.status_code == 200
    session_id = response.json()["session_id"]
    assert get_engine().get_session(session_id).intent == "手动导入"


def test_internal_example_import_requires_service_auth(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    response = client.post("/internal/examples/ensure",json={"user_id":"u1"},headers=_auth())
    assert response.status_code == 401


class _ProcessPreferences:
    def __init__(self, values):
        self.values = values

    def get_preference(self, user_id, key):
        return self.values.get((user_id, key))

    def set_preference(self, user_id, key, value):
        self.values[(user_id, key)] = value


def _import_examples_worker(workspace, values, counter, started, release):
    engine = _FakeEngine("业务分析")
    engine._workspace = Path(workspace)

    def import_zip(_engine, _path, **_kwargs):
        with counter.get_lock():
            counter.value += 1
        started.set()
        assert release.wait(timeout=5)
        return {"session_id": "s1"}

    ensure_user_examples_imported(
        user_id="u1", engine=engine, user_db=_ProcessPreferences(values),
        env_value=str(Path(workspace) / "example.zip"), import_session_zip=import_zip,
    )


@pytest.mark.process
def test_two_workers_import_examples_once(tmp_path: Path) -> None:
    import multiprocessing

    (tmp_path / "example.zip").write_bytes(b"fixture")
    ctx = multiprocessing.get_context("spawn")
    with ctx.Manager() as manager:
        values = manager.dict()
        counter = ctx.Value("i", 0)
        started, release = ctx.Event(), ctx.Event()
        workers = [ctx.Process(target=_import_examples_worker, args=(str(tmp_path), values, counter, started, release)) for _ in range(2)]
        try:
            workers[0].start()
            assert started.wait(timeout=5)
            workers[1].start()
            release.set()
            for worker in workers:
                worker.join(timeout=5)
                assert worker.exitcode == 0
            assert counter.value == 1
            assert values[("u1", EXAMPLES_IMPORTED_AT_KEY)]
        finally:
            release.set()
            for worker in workers:
                if worker.is_alive():
                    worker.terminate()
                    worker.join(timeout=5)

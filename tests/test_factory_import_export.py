from __future__ import annotations

import io
import json
import zipfile
from pathlib import Path

from blade_agent.server.routes._factory_import_export import _do_import


class _StoreStub:
    def __init__(self, root: Path) -> None:
        self._root = root

    def create(self, *, user_id: str, name: str, description: str):
        del user_id, name, description
        return type("Software", (), {"id": 1})()

    def ensure_factory_share_dir(self, software_id: int) -> Path:
        return self._root / str(software_id) / ".share"

    def import_topic_module(self, *args, **kwargs) -> None:
        del args, kwargs

    def import_shared_file(self, *args, **kwargs) -> None:
        del args, kwargs

    def bind_issue_session(self, *args, **kwargs) -> None:
        del args, kwargs


class _SolutionRegistryStub:
    """Minimal stub that reports all solution_ids as valid."""

    def __contains__(self, item: str) -> bool:
        return True

    def list_all(self) -> list:
        return []


class _EngineStub:
    def __init__(self, root: Path) -> None:
        self._root = root
        self.calls: list[dict[str, object]] = []
        self.solution_registry = _SolutionRegistryStub()

    def create_session(self, intent: str, **kwargs):
        self.calls.append({"intent": intent, **kwargs})
        return "new-session-1"

    def get_session_sandbox(self, session_id: str) -> Path:
        return self._root / session_id / "workspace"


def test_factory_import_restores_biz_role_from_session_setup_snapshot(tmp_path: Path) -> None:
    meta = {
        "version": 1,
        "software": {"name": "demo", "description": "", "issue_session_id": None},
        "topics": [],
        "topic_modules": [],
        "shared_files": [],
        "session_ids": ["old-session-1"],
    }

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("meta.json", json.dumps(meta))
        zf.writestr(
            "sessions/old-session-1/session_metadata.json",
            json.dumps({"solution_id": "software_factory"}),
        )
        zf.writestr(
            "sessions/old-session-1/.blade/session-setup.json",
            json.dumps({"biz_role_id": "issue_planner"}),
        )

    buf.seek(0)
    with zipfile.ZipFile(buf) as zf:
        engine = _EngineStub(tmp_path)
        store = _StoreStub(tmp_path)
        _do_import(engine, store, zf, meta, "user-1")

    assert engine.calls
    assert engine.calls[0]["solution_id"] == "software_factory"
    assert engine.calls[0]["biz_role_id"] == "issue_planner"


def test_factory_import_normalizes_legacy_solution_id_written_as_issue_role(tmp_path: Path) -> None:
    meta = {
        "version": 1,
        "software": {"name": "demo", "description": "", "issue_session_id": None},
        "topics": [],
        "topic_modules": [],
        "shared_files": [],
        "session_ids": ["old-session-1"],
    }

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("meta.json", json.dumps(meta))
        zf.writestr(
            "sessions/old-session-1/session_metadata.json",
            json.dumps({"solution_id": "sf_module_sperate"}),
        )

    class _Registry:
        def __contains__(self, value: object) -> bool:
            return isinstance(value, str) and value == "software_factory"

        def list_all(self):
            return [
                type(
                    "Solution",
                    (),
                    {
                        "id": "software_factory",
                        "data": {"software_factory": {"issue_role": "sf_module_sperate"}},
                    },
                )()
            ]

    buf.seek(0)
    with zipfile.ZipFile(buf) as zf:
        engine = _EngineStub(tmp_path)
        engine.solution_registry = _Registry()
        store = _StoreStub(tmp_path)
        _do_import(engine, store, zf, meta, "user-1")

    assert engine.calls
    assert engine.calls[0]["solution_id"] == "software_factory"
    assert engine.calls[0]["biz_role_id"] == "sf_module_sperate"


def test_factory_import_normalizes_legacy_solution_id_written_as_role_id(tmp_path: Path) -> None:
    meta = {
        "version": 1,
        "software": {"name": "demo", "description": "", "issue_session_id": None},
        "topics": [],
        "topic_modules": [],
        "shared_files": [],
        "session_ids": ["old-session-1"],
    }

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("meta.json", json.dumps(meta))
        zf.writestr(
            "sessions/old-session-1/session_metadata.json",
            json.dumps({"solution_id": "sf_prd"}),
        )

    class _Registry:
        def __contains__(self, value: object) -> bool:
            return isinstance(value, str) and value == "software_factory"

        def list_all(self):
            role = type("Role", (), {"id": "sf_prd"})()
            return [
                type(
                    "Solution",
                    (),
                    {
                        "id": "software_factory",
                        "roles": (role,),
                        "data": {"software_factory": {"issue_role": "sf_module_sperate"}},
                    },
                )()
            ]

    buf.seek(0)
    with zipfile.ZipFile(buf) as zf:
        engine = _EngineStub(tmp_path)
        engine.solution_registry = _Registry()
        store = _StoreStub(tmp_path)
        _do_import(engine, store, zf, meta, "user-1")

    assert engine.calls
    assert engine.calls[0]["solution_id"] == "software_factory"
    assert engine.calls[0]["biz_role_id"] == "sf_prd"

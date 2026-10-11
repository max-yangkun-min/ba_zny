"""远端 solution 包内容不合法时，应作为客户端校验错误而不是服务端故障。

覆盖 issue #1156：registry 里的 solution.yaml 用了非法 initial_mode，
/api/solutions/ensure-from-registry 曾返回 502 并作为 error 进入 Sentry。
"""

from __future__ import annotations

import io
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.host._engine_session_state import EngineSessionStateMixin
from blade_agent.host.solutions import (
    HubSolutionRef,
    SolutionLoadError,
    hub_solution_ref_from_id,
    load_manifest,
    solution_ref_manifest_id,
)
from blade_agent.host.solutions.remote_sync import (
    RemoteSolutionError,
    RemoteSolutionManifestError,
    download_and_unpack,
    fetch_solution_archive,
    resolve_registry_coord,
)
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.routes import solutions

_SOLUTION_YAML = "\n".join(
    [
        "id: fpv-mission-planner",
        "name: 单兵FPV任务规划",
        "manifest_version: 3",
        "version: 0.1.0",
        "layout_type: default",
        "initial_mode: chatting",
        "roles:",
        "  - default",
    ]
)


@pytest.fixture(autouse=True)
def _visible_to_viewer(monkeypatch: pytest.MonkeyPatch) -> None:
    """这些用例测包内容；可见性检查另有专门用例。"""
    monkeypatch.setattr(
        "blade_agent.host.solutions.remote_sync.ensure_solution_visible",
        lambda *args, **kwargs: None,
    )


def _auth(user_id: str = "user-1") -> AuthenticatedUser:
    return AuthenticatedUser(user_id=user_id, username=user_id, avatar_url=None)


def _solution_zip(solution_yaml: str | None) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as zf:
        if solution_yaml is not None:
            zf.writestr("solution.yaml", solution_yaml)
        zf.writestr("roles/default/role.yaml", "id: default\nname: Default\nversion: 0.1.0\n")
    return buffer.getvalue()


def test_solution_download_disables_http_cache(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[str, dict[str, object]]] = []

    class _Response:
        status_code = 200
        content = b"latest solution"
        text = ""

    def _get(url: str, **kwargs: object) -> _Response:
        calls.append((url, kwargs))
        return _Response()

    monkeypatch.setattr("blade_agent.host.solutions.remote_sync.httpx.get", _get)

    assert fetch_solution_archive(
        "https://hub.example.com",
        "blade",
        "demo",
        service_token="secret",
    ) == b"latest solution"
    assert calls == [
        (
            "https://hub.example.com/api/solutions/blade/demo/download",
            {
                "headers": {
                    "Cache-Control": "no-cache",
                    "Pragma": "no-cache",
                    "X-Service-Token": "secret",
                },
                "timeout": 30.0,
                "trust_env": False,
                "follow_redirects": True,
            },
        )
    ]


def test_resolve_registry_coord_rejects_bare_package_name() -> None:
    with pytest.raises(RemoteSolutionError, match="组织/名称"):
        resolve_registry_coord("demo", registry_url="https://hub.example.com")


def test_manifest_error_carries_field_value_and_allowed(tmp_path: Path) -> None:
    solution_dir = tmp_path / "demo"
    solution_dir.mkdir()
    (solution_dir / "solution.yaml").write_text(_SOLUTION_YAML, encoding="utf-8")

    with pytest.raises(SolutionLoadError) as excinfo:
        load_manifest(solution_dir)

    assert excinfo.value.field == "initial_mode"
    assert excinfo.value.value == "chatting"
    assert excinfo.value.allowed == ("executing", "planning")


def test_malformed_ui_json_is_a_content_error(tmp_path: Path) -> None:
    solution_dir = tmp_path / "demo"
    solution_dir.mkdir()
    (solution_dir / "solution.yaml").write_text(
        _SOLUTION_YAML.replace("initial_mode: chatting\n", ""), encoding="utf-8"
    )
    (solution_dir / "ui.json").write_text("{not json", encoding="utf-8")

    with pytest.raises(SolutionLoadError):
        load_manifest(solution_dir)


def test_unreadable_ui_json_stays_an_os_error(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """读不到 ui.json 是环境问题，包成 SolutionLoadError 会让它被误判成内容错误。"""
    solution_dir = tmp_path / "demo"
    solution_dir.mkdir()
    (solution_dir / "solution.yaml").write_text(
        _SOLUTION_YAML.replace("initial_mode: chatting\n", ""), encoding="utf-8"
    )
    ui_json = solution_dir / "ui.json"
    ui_json.write_text('{"branding": {}}', encoding="utf-8")

    original_read_text = Path.read_text

    def _read_text(self: Path, *args: object, **kwargs: object) -> str:
        if self == ui_json:
            raise OSError(5, "Input/output error")
        return original_read_text(self, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", _read_text)

    with pytest.raises(OSError) as excinfo:
        load_manifest(solution_dir)

    assert not isinstance(excinfo.value, SolutionLoadError)


def test_download_rejects_invalid_manifest_as_content_error(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        "blade_agent.host.solutions.remote_sync.fetch_solution_archive",
        lambda *args, **kwargs: _solution_zip(_SOLUTION_YAML),
    )

    with pytest.raises(RemoteSolutionManifestError) as excinfo:
        download_and_unpack(
            "yanbingzheng/fpv-mission-planner",
            user_solutions_root=tmp_path,
            viewer_token="viewer",
            registry_url="https://hub.example.com",
            service_token="token",
        )

    error = excinfo.value
    assert isinstance(error, RemoteSolutionError)
    assert error.registry_id == "yanbingzheng/fpv-mission-planner"
    assert error.field == "initial_mode"
    assert error.value == "chatting"
    assert error.allowed == ("executing", "planning")
    # 校验消息不应把服务端绝对路径泄露给调用方。
    assert str(tmp_path) not in error.reason
    assert error.reason.startswith("solution.yaml")
    # 非法包不能留在用户目录里，否则下次扫描会反复报错。
    assert not (tmp_path / "fpv-mission-planner").exists()


def test_download_reports_missing_manifest_as_content_error(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        "blade_agent.host.solutions.remote_sync.fetch_solution_archive",
        lambda *args, **kwargs: _solution_zip(None),
    )

    with pytest.raises(RemoteSolutionManifestError) as excinfo:
        download_and_unpack(
            "yanbingzheng/fpv-mission-planner",
            user_solutions_root=tmp_path,
            viewer_token="viewer",
            registry_url="https://hub.example.com",
            service_token="token",
        )

    assert excinfo.value.reason == "下载包缺 solution.yaml"


def test_download_rejects_manifest_id_different_from_hub_package_name(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    manifest = _SOLUTION_YAML.replace("id: fpv-mission-planner", "id: fpv_mission_planner").replace(
        "initial_mode: chatting\n", ""
    )
    monkeypatch.setattr(
        "blade_agent.host.solutions.remote_sync.fetch_solution_archive",
        lambda *args, **kwargs: _solution_zip(manifest),
    )

    with pytest.raises(RemoteSolutionManifestError) as excinfo:
        download_and_unpack(
            "yanbingzheng/fpv-mission-planner",
            user_solutions_root=tmp_path,
            viewer_token="viewer",
            registry_url="https://hub.example.com",
            service_token="token",
        )

    error = excinfo.value
    assert error.field == "id"
    assert error.value == "fpv_mission_planner"
    assert error.allowed == ("yanbingzheng/fpv-mission-planner",)
    assert not (tmp_path / "fpv-mission-planner").exists()


def test_invalid_solution_update_keeps_installed_package(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    installed = tmp_path / "fpv-mission-planner"
    installed.mkdir()
    (installed / "solution.yaml").write_text("previous version", encoding="utf-8")
    monkeypatch.setattr(
        "blade_agent.host.solutions.remote_sync.fetch_solution_archive",
        lambda *args, **kwargs: _solution_zip(_SOLUTION_YAML),
    )

    with pytest.raises(RemoteSolutionManifestError):
        download_and_unpack(
            "yanbingzheng/fpv-mission-planner",
            user_solutions_root=tmp_path,
            viewer_token="viewer",
            registry_url="https://hub.example.com",
            service_token="token",
        )

    assert (installed / "solution.yaml").read_text(encoding="utf-8") == "previous version"
    assert sorted(path.name for path in tmp_path.iterdir()) == ["fpv-mission-planner"]


def test_valid_solution_update_replaces_installed_package(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    installed = tmp_path / "fpv-mission-planner"
    installed.mkdir()
    (installed / "old.txt").write_text("previous version", encoding="utf-8")
    manifest = _SOLUTION_YAML.replace("initial_mode: chatting\n", "").replace(
        "id: fpv-mission-planner", "id: yanbingzheng/fpv-mission-planner"
    )
    monkeypatch.setattr(
        "blade_agent.host.solutions.remote_sync.fetch_solution_archive",
        lambda *args, **kwargs: _solution_zip(manifest),
    )

    assert download_and_unpack(
        "yanbingzheng/fpv-mission-planner",
        user_solutions_root=tmp_path,
        viewer_token="viewer",
        registry_url="https://hub.example.com",
        service_token="token",
    ) == "fpv-mission-planner"

    assert not (installed / "old.txt").exists()
    assert (installed / "solution.yaml").read_text(encoding="utf-8") == manifest
    assert sorted(path.name for path in tmp_path.iterdir()) == ["fpv-mission-planner"]


def test_solution_update_restores_old_package_when_swap_fails(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    installed = tmp_path / "fpv-mission-planner"
    installed.mkdir()
    (installed / "old.txt").write_text("previous version", encoding="utf-8")
    manifest = _SOLUTION_YAML.replace("initial_mode: chatting\n", "").replace(
        "id: fpv-mission-planner", "id: yanbingzheng/fpv-mission-planner"
    )
    monkeypatch.setattr(
        "blade_agent.host.solutions.remote_sync.fetch_solution_archive",
        lambda *args, **kwargs: _solution_zip(manifest),
    )
    original_rename = Path.rename

    def _rename(self: Path, target: Path) -> Path:
        if self.name.startswith(".fpv-mission-planner.incoming-"):
            raise OSError("simulated swap failure")
        return original_rename(self, target)

    monkeypatch.setattr(Path, "rename", _rename)

    with pytest.raises(OSError, match="simulated swap failure"):
        download_and_unpack(
            "yanbingzheng/fpv-mission-planner",
            user_solutions_root=tmp_path,
            viewer_token="viewer",
            registry_url="https://hub.example.com",
            service_token="token",
        )

    assert (installed / "old.txt").read_text(encoding="utf-8") == "previous version"
    assert sorted(path.name for path in tmp_path.iterdir()) == ["fpv-mission-planner"]


def test_manifest_user_message_leads_with_business_wording() -> None:
    """打开方案的多数是非技术用户：先说清楚现象和该找谁，字段名放到作者排查信息里。"""
    error = RemoteSolutionManifestError(
        "solution.yaml has unsupported initial_mode='chatting'",
        registry_id="yanbingzheng/fpv-mission-planner",
        field="initial_mode",
        value="chatting",
        allowed=("executing", "planning"),
    )

    message = error.user_message
    head, _, diagnostic = message.partition("(作者排查信息:")

    assert "无法打开方案" in head
    assert "请联系方案作者更新后重新发布" in head
    assert "yanbingzheng/fpv-mission-planner" in head
    # 字段名/枚举值属于作者排查信息，不应出现在给使用者看的正文里。
    assert "initial_mode" not in head
    assert "executing" not in head
    assert "initial_mode" in diagnostic
    assert "chatting" in diagnostic
    assert "executing、planning" in diagnostic


def test_new_session_solution_refreshes_remote_into_isolated_directories(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    builtin = SimpleNamespace(id="general_chat")

    class _Registry:
        def ids(self) -> frozenset[str]:
            return frozenset({"general_chat"})

        def is_builtin(self, solution_id: str) -> bool:
            return solution_id == "general_chat"

        def get(self, solution_id: str):
            assert solution_id == "general_chat"
            return builtin

        def load_from_dir(self, source_dir: Path, **kwargs: object):
            return SimpleNamespace(
                id="fpv-mission-planner",
                source_dir=source_dir,
                ref=kwargs["solution_ref"],
            )

    engine = EngineSessionStateMixin()
    engine._solution_registry = _Registry()
    engine._skill_registry = SimpleNamespace()
    engine.reload_solution_registry = lambda: engine._solution_registry
    refreshes: list[str] = []

    def _download(ref: HubSolutionRef, *, user_solutions_root: Path, viewer_token=None) -> str:
        refreshes.append(solution_ref_manifest_id(ref))
        source = user_solutions_root / "fpv-mission-planner"
        source.mkdir()
        (source / "version.txt").write_text(str(len(refreshes)), encoding="utf-8")
        return "fpv-mission-planner"

    monkeypatch.setattr(
        "blade_agent.host.solutions.remote_sync.download_and_unpack",
        _download,
    )

    assert engine.solution_for_new_session("general_chat", viewer_token=None) == (builtin, True)
    first, first_is_builtin = engine.solution_for_new_session(
        "yanbingzheng/fpv-mission-planner", viewer_token="viewer"
    )
    second, second_is_builtin = engine.solution_for_new_session(
        "yanbingzheng/fpv-mission-planner", viewer_token="viewer"
    )

    assert not first_is_builtin
    assert not second_is_builtin
    assert refreshes == [
        "yanbingzheng/fpv-mission-planner",
        "yanbingzheng/fpv-mission-planner",
    ]
    assert first.source_dir != second.source_dir
    assert first.ref == hub_solution_ref_from_id("yanbingzheng/fpv-mission-planner")
    assert second.ref == hub_solution_ref_from_id("yanbingzheng/fpv-mission-planner")
    assert (first.source_dir / "version.txt").read_text() == "1"
    assert (second.source_dir / "version.txt").read_text() == "2"

    engine.release_staged_solution(first)
    engine.release_staged_solution(second)
    assert first.ref == hub_solution_ref_from_id("yanbingzheng/fpv-mission-planner")
    assert second.ref == hub_solution_ref_from_id("yanbingzheng/fpv-mission-planner")
    assert not first.source_dir.exists()
    assert not second.source_dir.exists()


def _registry_app(error: Exception) -> FastAPI:
    def _raise(registry_id: str, **_kwargs):
        raise error

    app = FastAPI()
    app.include_router(solutions.router)
    app.dependency_overrides[solutions.get_current_auth] = lambda: _auth()
    app.state.fake_engine = SimpleNamespace(
        solution_for_new_session=_raise,
        release_staged_solution=lambda solution: None,
    )
    return app


def test_ensure_from_registry_returns_full_hub_coordinate(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app = FastAPI()
    app.include_router(solutions.router)
    app.dependency_overrides[solutions.get_current_auth] = lambda: _auth()
    staged = SimpleNamespace(
        id="fpv-mission-planner",
        ref=HubSolutionRef(org="yanbingzheng", name="fpv-mission-planner"),
        roles=(),
    )
    released: list[object] = []
    app.state.fake_engine = SimpleNamespace(
        solution_for_new_session=lambda registry_id, **_kwargs: (staged, False),
        release_staged_solution=released.append,
    )
    monkeypatch.setattr(solutions, "get_engine", lambda: app.state.fake_engine)
    monkeypatch.setattr(
        solutions,
        "get_user_db",
        lambda: SimpleNamespace(
            get_biz_role_whitelist=lambda user_id, solution_id: None
        ),
    )

    with TestClient(app) as client:
        response = client.post(
            "/api/solutions/ensure-from-registry",
            json={"registry_id": "yanbingzheng/fpv-mission-planner"},
        )

    assert response.status_code == 200
    assert response.json() == {
        "solution_id": "fpv-mission-planner",
        "registry_id": "yanbingzheng/fpv-mission-planner",
        "solution_ref": {
            "source": "hub",
            "org": "yanbingzheng",
            "name": "fpv-mission-planner",
        },
        "roles": [],
    }
    assert released == [staged]


def test_ensure_from_registry_rejects_bare_name_with_guidance(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app = FastAPI()
    app.include_router(solutions.router)
    app.dependency_overrides[solutions.get_current_auth] = lambda: _auth()
    monkeypatch.setattr(
        solutions,
        "get_engine",
        lambda: SimpleNamespace(release_staged_solution=lambda _solution: None),
    )

    with TestClient(app) as client:
        response = client.post(
            "/api/solutions/ensure-from-registry",
            json={"registry_id": "expense-review"},
        )

    assert response.status_code == 422
    assert "组织/名称" in response.json()["detail"]
    assert "SDK 上传临时 Solution" in response.json()["detail"]


def test_ensure_from_registry_returns_422_for_invalid_manifest(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    error = RemoteSolutionManifestError(
        "solution.yaml has unsupported initial_mode='chatting'",
        registry_id="yanbingzheng/fpv-mission-planner",
        field="initial_mode",
        value="chatting",
        allowed=("executing", "planning"),
    )
    app = _registry_app(error)
    monkeypatch.setattr(solutions, "get_engine", lambda: app.state.fake_engine)

    with TestClient(app) as client:
        response = client.post(
            "/api/solutions/ensure-from-registry",
            json={"registry_id": "yanbingzheng/fpv-mission-planner"},
        )

    assert response.status_code == 422
    detail = response.json()["detail"]
    # 前端只展示字符串 detail，所以必须返回可读文案而不是结构体。
    assert isinstance(detail, str)
    assert "无法打开方案" in detail
    assert "initial_mode" in detail
    assert "executing、planning" in detail


def test_ensure_from_registry_keeps_502_for_transport_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app = _registry_app(RemoteSolutionError("blade_hub 不可达: timeout"))
    monkeypatch.setattr(solutions, "get_engine", lambda: app.state.fake_engine)

    with TestClient(app) as client:
        response = client.post(
            "/api/solutions/ensure-from-registry",
            json={"registry_id": "yanbingzheng/fpv-mission-planner"},
        )

    assert response.status_code == 502


def test_ensure_from_registry_returns_404_for_solution_user_cannot_see(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from blade_agent.host.solutions import SolutionNotFound

    app = _registry_app(SolutionNotFound("找不到 Solution：rival/secret"))
    monkeypatch.setattr(solutions, "get_engine", lambda: app.state.fake_engine)

    with TestClient(app) as client:
        response = client.post(
            "/api/solutions/ensure-from-registry",
            json={"registry_id": "rival/secret"},
        )

    assert response.status_code == 404

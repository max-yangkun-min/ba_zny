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
from blade_agent.host.solutions import SolutionLoadError, load_manifest
from blade_agent.host.solutions.remote_sync import (
    RemoteSolutionError,
    RemoteSolutionManifestError,
    download_and_unpack,
)
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.routes import solutions

_SOLUTION_YAML = "\n".join(
    [
        "id: fpv-mission-planner",
        "name: 单兵FPV任务规划",
        "manifest_version: 3",
        "version: 0.1.0",
        "layout_type: chat-preview",
        "initial_mode: chatting",
        "roles:",
        "  - default",
    ]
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
            registry_url="https://hub.example.com",
            service_token="token",
        )

    assert excinfo.value.reason == "下载包缺 solution.yaml"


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


class _StubRegistry:
    """只实现 ensure_solution_from_registry 用到的那部分 SolutionRegistry 接口。"""

    def __init__(self, errors: dict[str, Exception], installed: set[str] | None = None) -> None:
        self._errors = errors
        self._installed = installed or set()

    def __contains__(self, solution_id: str) -> bool:
        return solution_id in self._installed

    def list_invalid(self) -> dict[str, str]:
        return {key: str(exc) for key, exc in self._errors.items()}

    def invalid_error(self, key: str) -> Exception | None:
        return self._errors.get(key)


def _engine_with_failed_registration(tmp_path: Path, cause: Exception) -> EngineSessionStateMixin:
    engine = EngineSessionStateMixin()
    engine._user_solutions_root = tmp_path
    # registry 用目录名而不是 manifest id 记录失败原因。
    engine._solution_registry = _StubRegistry({"fpv-mission-planner": cause})
    engine.reload_solution_registry = lambda: engine._solution_registry
    return engine


def _ensure(engine: EngineSessionStateMixin) -> str:
    with pytest.MonkeyPatch.context() as patcher:
        patcher.setattr(
            "blade_agent.host.solutions.remote_sync.resolve_registry_coord",
            lambda raw: "yanbingzheng/fpv-mission-planner",
        )
        patcher.setattr(
            "blade_agent.host.solutions.remote_sync.download_and_unpack",
            lambda coord, **kwargs: "fpv_mission_planner",
        )
        return engine.ensure_solution_from_registry("yanbingzheng/fpv-mission-planner")


def test_registration_failure_after_download_is_a_content_error(tmp_path: Path) -> None:
    """solution.yaml 合法、但 AGENTS.md.j2 语法错误时，失败只在热加载注册阶段暴露。

    这一段以前抛普通 RemoteSolutionError，仍然会让接口返回 502。
    """
    package_dir = tmp_path / "fpv-mission-planner"
    engine = _engine_with_failed_registration(
        tmp_path,
        SolutionLoadError(
            f"failed to parse template {package_dir / 'roles' / 'pilot' / 'AGENTS.md.j2'}: "
            "line 3: unexpected '}'"
        ),
    )

    with pytest.raises(RemoteSolutionManifestError) as excinfo:
        _ensure(engine)

    error = excinfo.value
    assert error.registry_id == "yanbingzheng/fpv-mission-planner"
    # 目录名与 manifest id 不同也要能查到失败原因，否则只剩「未知原因」。
    assert "AGENTS.md.j2" in error.reason
    assert "未知原因" not in error.reason
    assert str(tmp_path) not in error.user_message


def test_registration_failure_keeps_service_error_for_operational_causes(
    tmp_path: Path,
) -> None:
    """加载时读不到文件属于机器问题，必须保持 502，不能被 422 吞掉告警。"""
    engine = _engine_with_failed_registration(
        tmp_path, PermissionError("[Errno 13] Permission denied: 'role.yaml'")
    )

    with pytest.raises(RemoteSolutionError) as excinfo:
        _ensure(engine)

    assert not isinstance(excinfo.value, RemoteSolutionManifestError)


def test_invalid_repackage_does_not_fall_back_to_the_installed_solution(
    tmp_path: Path,
) -> None:
    """重新下载时内容非法：旧目录已被删掉，回退只会返回一个没有文件的幻影。

    传输失败发生在删除之前，旧目录还在，那条回退仍然要保留（见下一个用例）。
    """
    engine = EngineSessionStateMixin()
    engine._user_solutions_root = tmp_path
    engine._solution_registry = _StubRegistry({}, installed={"fpv-mission-planner"})
    engine.reload_solution_registry = lambda: engine._solution_registry

    def _download(coord: str, **kwargs: object) -> str:
        raise RemoteSolutionManifestError(
            "下载包缺 solution.yaml",
            registry_id=coord,
            field="solution.yaml",
        )

    with pytest.raises(RemoteSolutionManifestError):
        with pytest.MonkeyPatch.context() as patcher:
            patcher.setattr(
                "blade_agent.host.solutions.remote_sync.resolve_registry_coord",
                lambda raw: "yanbingzheng/fpv-mission-planner",
            )
            patcher.setattr(
                "blade_agent.host.solutions.remote_sync.download_and_unpack", _download
            )
            engine.ensure_solution_from_registry("yanbingzheng/fpv-mission-planner")


def test_transport_failure_still_falls_back_to_the_installed_solution(
    tmp_path: Path,
) -> None:
    """Hub 不可达时下载在删除任何文件之前就失败了，已装好的方案应该照常打开。"""
    engine = EngineSessionStateMixin()
    engine._user_solutions_root = tmp_path
    engine._solution_registry = _StubRegistry({}, installed={"fpv-mission-planner"})
    engine.reload_solution_registry = lambda: engine._solution_registry

    def _download(coord: str, **kwargs: object) -> str:
        raise RemoteSolutionError("blade_hub 不可达: timeout")

    with pytest.MonkeyPatch.context() as patcher:
        patcher.setattr(
            "blade_agent.host.solutions.remote_sync.resolve_registry_coord",
            lambda raw: "yanbingzheng/fpv-mission-planner",
        )
        patcher.setattr(
            "blade_agent.host.solutions.remote_sync.download_and_unpack", _download
        )
        assert (
            engine.ensure_solution_from_registry("yanbingzheng/fpv-mission-planner")
            == "fpv-mission-planner"
        )


def test_registration_failure_without_recorded_cause_stays_service_error(
    tmp_path: Path,
) -> None:
    """连失败原因都没记下时无从判断，保守按服务端故障处理。"""
    engine = EngineSessionStateMixin()
    engine._user_solutions_root = tmp_path
    engine._solution_registry = _StubRegistry({})
    engine.reload_solution_registry = lambda: engine._solution_registry

    with pytest.raises(RemoteSolutionError) as excinfo:
        _ensure(engine)

    assert not isinstance(excinfo.value, RemoteSolutionManifestError)


def _registry_app(error: Exception) -> FastAPI:
    def _raise(registry_id: str) -> str:
        raise error

    app = FastAPI()
    app.include_router(solutions.router)
    app.dependency_overrides[solutions.get_current_auth] = lambda: _auth()
    app.state.fake_engine = SimpleNamespace(ensure_solution_from_registry=_raise)
    return app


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

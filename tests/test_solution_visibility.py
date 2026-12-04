"""远端 Solution 只有当前用户在 Hub 上看得到才下载（服务令牌能读任意私有方案）。"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import httpx
import pytest

from blade_agent.host.skills.registry import SkillRegistry
from blade_agent.host.solutions import remote_sync
from blade_agent.host.solutions.remote_sync import (
    RemoteSolutionError,
    SolutionNotVisibleError,
    download_and_unpack,
    ensure_solution_visible,
)

HUB = "https://hub.example.com"


class _Resp:
    def __init__(self, status: int, payload: Any = None) -> None:
        self.status_code = status
        self._payload = payload
        self.content = b"x" if payload is not None else b""

    def json(self) -> Any:
        return self._payload


def _fake_get(monkeypatch: pytest.MonkeyPatch, routes: dict[str, Any]) -> list[tuple[str, dict]]:
    """routes: 路径 -> _Resp 或 (params -> _Resp) 的函数。返回调用记录。"""
    calls: list[tuple[str, dict]] = []

    def get(url: str, *, headers=None, params=None, **_kwargs):
        path = url.removeprefix(HUB)
        calls.append((path, {"headers": headers or {}, "params": params or {}}))
        handler = routes[path]
        return handler(params or {}) if callable(handler) else handler

    monkeypatch.setattr(remote_sync.httpx, "get", get)
    return calls


def test_readable_detail_is_visible(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = _fake_get(monkeypatch, {"/api/solutions/acme/review": _Resp(200, {})})

    ensure_solution_visible(HUB, "acme", "review", viewer_token="pat-a")

    assert calls[0][1]["headers"] == {"Authorization": "Bearer pat-a"}
    assert len(calls) == 1


def test_deployed_solution_found_in_list_is_visible(monkeypatch: pytest.MonkeyPatch) -> None:
    def listing(params: dict) -> _Resp:
        if params["offset"] == "0":
            return _Resp(200, {"solutions": [{"org": "other", "id": "x"}], "total": 2})
        return _Resp(200, {"solutions": [{"org": "acme", "id": "review"}], "total": 2})

    _fake_get(
        monkeypatch,
        {"/api/solutions/acme/review": _Resp(404, {}), "/api/solutions": listing},
    )

    ensure_solution_visible(HUB, "acme", "review", viewer_token="pat-a")


def test_other_tenant_private_solution_is_not_visible(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_get(
        monkeypatch,
        {
            "/api/solutions/rival/secret": _Resp(404, {}),
            "/api/solutions": _Resp(200, {"solutions": [{"org": "acme", "id": "review"}], "total": 1}),
        },
    )

    with pytest.raises(SolutionNotVisibleError):
        ensure_solution_visible(HUB, "rival", "secret", viewer_token="pat-a")


def test_no_viewer_token_only_sees_readable_detail(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = _fake_get(monkeypatch, {"/api/solutions/rival/secret": _Resp(404, {})})

    with pytest.raises(SolutionNotVisibleError):
        ensure_solution_visible(HUB, "rival", "secret", viewer_token=None)
    assert calls[0][1]["headers"] == {}


def test_hub_error_is_not_treated_as_visible(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_get(monkeypatch, {"/api/solutions/acme/review": _Resp(500, {})})

    with pytest.raises(RemoteSolutionError) as excinfo:
        ensure_solution_visible(HUB, "acme", "review", viewer_token="pat-a")
    assert not isinstance(excinfo.value, SolutionNotVisibleError)


def test_download_checks_visibility_before_service_token_fetch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: list[str | None] = []

    def deny(_url, _org, _name, *, viewer_token):
        seen.append(viewer_token)
        raise SolutionNotVisibleError("找不到 Solution：rival/secret")

    def fetch(*_args, **_kwargs):
        pytest.fail("不可见的方案不能用服务令牌下载")

    monkeypatch.setattr(remote_sync, "ensure_solution_visible", deny)
    monkeypatch.setattr(remote_sync, "fetch_solution_archive", fetch)

    with pytest.raises(SolutionNotVisibleError):
        download_and_unpack(
            "rival/secret",
            user_solutions_root=tmp_path,
            viewer_token="pat-a",
            registry_url=HUB,
            service_token="svc",
        )
    assert seen == ["pat-a"]


def test_not_visible_maps_to_solution_not_found(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from blade_agent.host.engine import Engine
    from blade_agent.host.solutions import SolutionNotFound

    def deny(*_args, **_kwargs):
        raise SolutionNotVisibleError("找不到 Solution：rival/secret")

    monkeypatch.setattr(remote_sync, "download_and_unpack", deny)
    engine = Engine.__new__(Engine)
    engine.reload_solution_registry = lambda: type(  # type: ignore[method-assign]
        "R", (), {"ids": staticmethod(lambda: frozenset())}
    )()

    with pytest.raises(SolutionNotFound):
        engine.solution_for_new_session("rival/secret", viewer_token="pat-a")


def test_store_listing_hides_admin_only_skills(monkeypatch: pytest.MonkeyPatch) -> None:
    payload = {
        "skills": [
            {"id": "org-a/mine", "is_installed": False},
            {"id": "org-a/unshared", "admin_view": True},
        ],
        "total": 2,
    }

    def get(url, **_kwargs):
        request = httpx.Request("GET", url)
        return httpx.Response(200, json=payload, request=request)

    import blade_agent.host.skills.registry as registry_module

    monkeypatch.setattr(registry_module.httpx, "get", get)
    registry = SkillRegistry.__new__(SkillRegistry)
    registry._registry_url = HUB

    result = registry.list_store_skills("pat-admin", limit=50)

    assert [item["id"] for item in result["skills"]] == ["org-a/mine"]
    assert result["total"] == 1


def test_store_listing_backfills_after_hiding_admin_only_rows(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pages = {
        "0": [{"id": "org-a/u1", "admin_view": True}, {"id": "org-a/u2", "admin_view": True}],
        "2": [{"id": "org-a/mine"}],
    }

    def get(url, *, params, **_kwargs):
        request = httpx.Request("GET", url)
        return httpx.Response(
            200, json={"skills": pages[params["offset"]], "total": 3}, request=request
        )

    import blade_agent.host.skills.registry as registry_module

    monkeypatch.setattr(registry_module.httpx, "get", get)
    registry = SkillRegistry.__new__(SkillRegistry)
    registry._registry_url = HUB

    result = registry.list_store_skills("pat-admin", limit=2)

    assert [item["id"] for item in result["skills"]] == ["org-a/mine"]
    assert result["total"] == 1


def test_store_total_excludes_admin_rows_on_later_pages(monkeypatch: pytest.MonkeyPatch) -> None:
    pages = {
        "0": [{"id": "org-a/u1", "admin_view": True}, {"id": "org-a/a"}, {"id": "org-a/b"}],
        "3": [{"id": "org-a/u2", "admin_view": True}],
    }

    def get(url, *, params, **_kwargs):
        request = httpx.Request("GET", url)
        return httpx.Response(
            200, json={"skills": pages[params["offset"]], "total": 4}, request=request
        )

    import blade_agent.host.skills.registry as registry_module

    monkeypatch.setattr(registry_module.httpx, "get", get)
    registry = SkillRegistry.__new__(SkillRegistry)
    registry._registry_url = HUB

    result = registry.list_store_skills("pat-admin", limit=2)

    assert [item["id"] for item in result["skills"]] == ["org-a/a", "org-a/b"]
    assert result["total"] == 2


@pytest.mark.parametrize("status", [400, 422])
def test_store_catalog_retries_legacy_hub_without_sort(
    monkeypatch: pytest.MonkeyPatch, status: int
) -> None:
    import blade_agent.host.skills.registry as registry_module

    calls = []

    def get(url, *, params, **_kwargs):
        calls.append(dict(params))
        request = httpx.Request("GET", url)
        if "sort" in params:
            return httpx.Response(status, request=request)
        page = [{"id": "org/first"}] if params["offset"] == "0" else [{"id": "org/second"}]
        return httpx.Response(200, json={"skills": page, "total": 2}, request=request)

    monkeypatch.setattr(registry_module.httpx, "get", get)
    registry = SkillRegistry(registry_url=HUB)
    result = registry.list_store_skills("pat", limit=1, sort="newest")
    assert result == {"skills": [{"id": "org/first"}], "total": 2, "ok": True}
    assert calls == [
        {"limit": "1", "offset": "0", "sort": "newest"},
        {"limit": "1", "offset": "0"},
        {"limit": "1", "offset": "1"},
    ]


def test_store_skill_preview_forwards_meta_only(monkeypatch: pytest.MonkeyPatch) -> None:
    import blade_agent.host.skills.registry as registry_module

    def get(url, *, params, headers, **_kwargs):
        assert url == f"{HUB}/api/skills/org/demo"
        assert params == {"meta_only": "true"}
        assert headers == {"Authorization": "Bearer pat"}
        return httpx.Response(200, json={
            "id": "org/demo", "content": "ignored", "showcase": {"tries": ["示例"]},
        }, request=httpx.Request("GET", url))

    monkeypatch.setattr(registry_module.httpx, "get", get)
    registry = SkillRegistry(registry_url=HUB)
    assert registry.preview_store_skill("org/demo", "pat") == {
        "id": "org/demo", "showcase": {"tries": ["示例"]},
    }
    assert registry.preview_store_skill("org/a/b", "pat") is None


def test_malformed_hub_list_is_a_remote_error(monkeypatch: pytest.MonkeyPatch) -> None:
    class _Bad(_Resp):
        def json(self) -> Any:
            raise ValueError("not json")

    _fake_get(
        monkeypatch,
        {"/api/solutions/acme/review": _Resp(404, {}), "/api/solutions": _Bad(200, "x")},
    )

    with pytest.raises(RemoteSolutionError) as excinfo:
        ensure_solution_visible(HUB, "acme", "review", viewer_token="pat-a")
    assert not isinstance(excinfo.value, SolutionNotVisibleError)


def test_store_total_scans_past_limit_when_no_admin_rows_seen_yet(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pages = {"0": [{"id": "org-a/a"}, {"id": "org-a/b"}], "2": [{"id": "org-a/u", "admin_view": True}]}

    def get(url, *, params, **_kwargs):
        request = httpx.Request("GET", url)
        return httpx.Response(
            200, json={"skills": pages[params["offset"]], "total": 3}, request=request
        )

    import blade_agent.host.skills.registry as registry_module

    monkeypatch.setattr(registry_module.httpx, "get", get)
    registry = SkillRegistry.__new__(SkillRegistry)
    registry._registry_url = HUB

    result = registry.list_store_skills("pat-admin", limit=2)

    assert result["total"] == 2


def test_solution_routes_skip_pat_for_builtin_refs(monkeypatch: pytest.MonkeyPatch) -> None:
    from types import SimpleNamespace

    from blade_agent.host.solutions import BuiltinSolutionRef, HubSolutionRef
    from blade_agent.server.routes import solutions as routes

    calls: list[str] = []
    monkeypatch.setattr(
        routes,
        "get_registry_pat_for_user",
        lambda user_id, **_kwargs: calls.append(user_id) or "pat",
    )
    auth = SimpleNamespace(user_id="u1", token="bearer")

    assert routes._viewer_token(auth, "general_chat") is None
    assert routes._viewer_token(auth, BuiltinSolutionRef(name="general_chat")) is None
    assert calls == []
    assert routes._viewer_token(auth, "acme/review") == "pat"
    assert routes._viewer_token(auth, HubSolutionRef(org="acme", name="review")) == "pat"
    assert calls == ["u1", "u1"]


@pytest.mark.parametrize(
    ("solution_ref", "expected"),
    [
        ('{"source":"hub","org":"acme","name":"review"}', "pat"),
        ('{"source":"builtin","name":"general_chat"}', None),
    ],
)
def test_session_import_passes_requester_token_for_hub_solutions(
    monkeypatch: pytest.MonkeyPatch, solution_ref: str, expected: str | None
) -> None:
    from types import SimpleNamespace

    from fastapi import BackgroundTasks

    from blade_agent.server.routes import sessions_files

    captured: dict[str, Any] = {}

    def fake_archive(_engine, _file, _name, user_id, **kwargs):
        captured.update(kwargs, user_id=user_id)
        return {"session_id": "s1"}

    pat_calls: list[str] = []
    monkeypatch.setattr(sessions_files, "get_engine", lambda: object())
    monkeypatch.setattr(sessions_files, "get_socketio_server", lambda: None)
    monkeypatch.setattr(sessions_files, "import_session_archive", fake_archive)
    monkeypatch.setattr(
        sessions_files,
        "get_registry_pat_for_user",
        lambda user_id, **_kwargs: pat_calls.append(user_id) or "pat",
    )

    sessions_files.import_session(
        BackgroundTasks(),
        file=SimpleNamespace(),
        name="",
        solution_id=None,
        solution_ref=solution_ref,
        solution_snapshot_session_id=None,
        auth=SimpleNamespace(user_id="u1", token="bearer"),
    )

    assert captured["user_id"] == "u1"
    assert captured["registry_token"] == expected
    assert pat_calls == (["u1"] if expected else [])


def test_lightweight_engine_without_latest_resolver_has_no_viewer_token(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio
    from types import SimpleNamespace

    from blade_agent.server.routes import sessions

    solution = SimpleNamespace(
        roles=(SimpleNamespace(id="default", imported_skills=()),),
        imported_skills=(),
        ref=None,
        id="general_chat",
    )
    engine = SimpleNamespace(solution_registry=SimpleNamespace(get=lambda _name: solution))

    async def no_token(_auth):
        pytest.fail("轻量引擎由 create_session 自己解析，路由不取凭证")

    monkeypatch.setattr(sessions, "_registry_token", no_token)
    monkeypatch.setattr(
        sessions,
        "get_user_db",
        lambda: SimpleNamespace(get_biz_role_whitelist=lambda *_args: None),
    )
    body = sessions.CreateSessionRequest(
        solution_ref={"source": "hub", "org": "acme", "name": "review"}
    )

    resolved = asyncio.run(
        sessions._resolve_session_solution_input(
            engine, body, "u1", auth=SimpleNamespace(user_id="u1", token="t")
        )
    )

    assert resolved.viewer_token is None


def test_board_validates_hub_solution_as_project_owner(monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio
    from types import SimpleNamespace

    from blade_agent.server.routes import agent_board

    seen: list[tuple[str, Any]] = []
    pat_calls: list[tuple[str, Any]] = []

    def resolve(solution_id, *, viewer_token):
        seen.append((solution_id, viewer_token))
        return SimpleNamespace(imported_skills=(), roles=()), False

    async def pat(user_id, *, bearer_token):
        pat_calls.append((user_id, bearer_token))
        return f"pat-{user_id}"

    def missing(_id):
        raise agent_board.SolutionNotFound(_id)

    monkeypatch.setattr(
        agent_board,
        "get_engine",
        lambda: SimpleNamespace(
            solution_registry=SimpleNamespace(get=missing),
            solution_for_new_session=resolve,
            release_staged_solution=lambda _s: None,
        ),
    )
    monkeypatch.setattr(agent_board, "get_registry_pat_for_user_async", pat)

    asyncio.run(
        agent_board._ensure_board_task_skill_credentials(
            SimpleNamespace(user_id="owner"),
            SimpleNamespace(user_id="member", token="member-bearer"),
            "acme/review",
            None,
        )
    )

    assert pat_calls == [("owner", None)]
    assert seen == [("acme/review", "pat-owner")]

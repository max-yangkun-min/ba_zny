from __future__ import annotations

import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server import deps
from blade_agent.server.auth import PLATFORM_USER_ID, AuthenticatedUser, UserDB
from blade_agent.server.routes import admin_site_notice
from blade_agent.server.site_notice_config import (
    SITE_NOTICE_CONFIG_KEY,
    SiteNoticeSettings,
    SiteNoticeSettingsStore,
)


pytestmark = pytest.mark.usefixtures("offline_app_runtime")

EMPTY_NOTICE = {"enabled": False, "title": "", "body": "", "notice_id": ""}


def _auth(user_id: str) -> AuthenticatedUser:
    return AuthenticatedUser(user_id=user_id, username=user_id, avatar_url=None)


def _client(*, user_db: UserDB, user_id: str) -> TestClient:
    app = FastAPI()
    app.include_router(admin_site_notice.router)
    app.dependency_overrides[deps.get_current_auth] = lambda: _auth(user_id)
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    app.dependency_overrides[deps.get_site_notice_store] = lambda: SiteNoticeSettingsStore(
        user_db
    )
    return TestClient(app)


def test_unconfigured_notice_is_hidden(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
    client = _client(user_db=user_db, user_id="admin")

    assert client.get("/api/admin/site-notice").json() == EMPTY_NOTICE


def test_notice_round_trip(user_db: UserDB) -> None:
    user_db.grant_admin("admin")
    client = _client(user_db=user_db, user_id="admin")

    saved = client.put(
        "/api/admin/site-notice",
        json={"enabled": True, "title": " 系统维护 ", "body": "周五 22:00 停机"},
    )
    assert saved.status_code == 200
    payload = saved.json()
    assert payload["enabled"] is True
    assert payload["title"] == "系统维护"
    assert payload["body"] == "周五 22:00 停机"
    assert payload["notice_id"]

    assert client.get("/api/admin/site-notice").json() == payload

    closed = client.put(
        "/api/admin/site-notice",
        json={"enabled": False, "title": "系统维护", "body": "周五 22:00 停机"},
    ).json()
    # 关闭只停展示，内容保留，重新打开时不用再填一遍。
    assert closed["enabled"] is False
    assert closed["title"] == "系统维护"


def test_empty_content_is_never_shown(user_db: UserDB) -> None:
    """没有文字的"通知"没有可展示的东西，保存了开启也必须落到关闭。"""
    user_db.grant_admin("admin")
    client = _client(user_db=user_db, user_id="admin")

    payload = client.put(
        "/api/admin/site-notice", json={"enabled": True, "title": "  ", "body": ""}
    ).json()

    assert payload["enabled"] is False
    assert payload["notice_id"] == ""


def test_each_save_issues_a_new_notice_id(user_db: UserDB) -> None:
    """用户"不再显示"按通知标识记录，改了内容就必须对所有人重新出现。"""
    user_db.grant_admin("admin")
    client = _client(user_db=user_db, user_id="admin")
    body = {"enabled": True, "title": "维护", "body": "第一次"}

    first = client.put("/api/admin/site-notice", json=body).json()["notice_id"]
    second = client.put("/api/admin/site-notice", json=body).json()["notice_id"]

    assert first and second and first != second


def test_non_admin_cannot_read_or_write(user_db: UserDB) -> None:
    user_db.grant_admin("boss")
    client = _client(user_db=user_db, user_id="member")

    assert client.get("/api/admin/site-notice").status_code == 403
    assert (
        client.put(
            "/api/admin/site-notice", json={"enabled": True, "title": "x", "body": ""}
        ).status_code
        == 403
    )
    assert SiteNoticeSettingsStore(user_db).load() == SiteNoticeSettings()


def test_runtime_config_has_the_same_notice_shape() -> None:
    """`/api/config` 由 Go 提供，两边的通知字段必须对得上。

    开发拓扑里 Go 网关把这个路径从 Python 的 `config.router` 切走了，所以这里
    只核对 Python 的模型形状；真实读写由
    `ba/internal/server/runtime_config_test.go` 覆盖。
    """
    from blade_agent.server.routes.config import RuntimeConfig

    assert RuntimeConfig().model_dump()["siteNotice"] == EMPTY_NOTICE


@pytest.mark.parametrize(
    "stored",
    [
        "not json",
        json.dumps(["enabled"]),
        json.dumps({"schema_version": 1, "enabled": "true"}),
        json.dumps({"schema_version": 1}),
    ],
)
def test_unreadable_settings_fall_back_to_hidden(user_db: UserDB, stored: str) -> None:
    """坏数据按"未配置"处理：宁可首页上没有通知条，也不要让页面卡在坏配置上。"""
    user_db.set_preference(PLATFORM_USER_ID, SITE_NOTICE_CONFIG_KEY, stored)

    notice = SiteNoticeSettingsStore(user_db).load()
    assert notice.enabled is False
    assert notice.title == ""

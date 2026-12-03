import json

import httpx
import pytest
import respx
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.routes import admin_recharge, recharge

ADMIN = "/api/admin/recharge"
CONFIG = "/api/recharge/config"
NOTIFY = "/api/recharge/notify"
WEBHOOK = "https://open.feishu.cn/open-apis/bot/v2/hook/example"
DRAFT = {
    "enabled": True,
    "account_name": " 收款公司 ",
    "bank_name": "示例银行",
    "bank_account": "00123",
    "feishu_webhook_url": WEBHOOK,
}
TRANSFER = {
    "amount": "2000.00",
    "payer_name": " 付款公司 ",
    "reference_code": "BA充值 00aB KWYZ",
    "note": "财务部",
}
SIGNATURE = "fiWS2+gh28DOydAv7hzONH/mDn9+b1Y4Y5ivXWXy8vA="


@pytest.fixture
def clients(user_db, monkeypatch):
    monkeypatch.setattr(recharge, "_pending_or_recent", set())
    monkeypatch.setattr(recharge, "public_service_url", lambda name: "https://auth.example/" if name == "oauth" else None)
    app = FastAPI()
    app.include_router(admin_recharge.router)
    app.include_router(recharge.router)
    user_db.grant_admin("admin")
    app.dependency_overrides[deps.get_user_db] = lambda: user_db

    def auth(request: Request):
        if request.headers.get("x-test-user") == "admin":
            return AuthenticatedUser("admin", "admin", None)
        return AuthenticatedUser("a-B", "maya", None, display_name="王小满")

    app.dependency_overrides[deps.get_current_auth] = auth
    with TestClient(app, headers={"x-test-user": "admin"}) as admin, TestClient(app) as user:
        yield admin, user


def test_config_and_secret_lifecycle(clients):
    admin, user = clients
    assert user.get(ADMIN).status_code == 403
    assert user.put(ADMIN, json=DRAFT).status_code == 403
    assert user.post(f"{ADMIN}/test").status_code == 403
    assert user.get(CONFIG).json() == {"available": False}
    assert user.post(NOTIFY, json=TRANSFER).status_code == 400

    incomplete = admin.put(ADMIN, json={**DRAFT, "bank_name": "  "}).json()
    assert incomplete["available"] is False
    assert user.get(CONFIG).json() == {"available": False}
    response = admin.put(ADMIN, json={**DRAFT, "feishu_webhook_secret": "secret"})
    assert response.status_code == 200
    settings = response.json()
    assert settings["available"] and settings["feishu_webhook_secret_configured"]
    assert "feishu_webhook_secret" not in settings
    assert admin.get(ADMIN).json() == settings
    assert user.get(CONFIG).json() == {
        "available": True, "account_name": "收款公司", "bank_name": "示例银行",
        "bank_account": "00123", "instructions": "",
    }

    assert admin.put(ADMIN, json=DRAFT).json()["feishu_webhook_secret_configured"]
    assert admin.put(ADMIN, json={**DRAFT, "feishu_webhook_secret": ""}).json()["feishu_webhook_secret_configured"]
    clear = {"clear_feishu_webhook_secret": True, "feishu_webhook_secret": "ignored"}
    assert not admin.put(ADMIN, json={**DRAFT, **clear}).json()["feishu_webhook_secret_configured"]
    assert admin.put(ADMIN, json={**DRAFT, "feishu_webhook_url": "file:///tmp/bot"}).status_code == 400


@pytest.mark.parametrize(("changes", "status"), [
    ({"reference_code": "BA充值 00aB IOYZ"}, 422),
    ({"reference_code": "BA充值 00aB KLWY"}, 422),
    ({"reference_code": " BA充值 00aB KWYZ"}, 422),
    ({"reference_code": "BA充值 00aC KWYZ"}, 400),
    ({"reference_code": "BA充值 00aB KWYZ extra"}, 422),
    ({"amount": "0.001"}, 422),
    ({"amount": "10.001"}, 422),
    ({"amount": "1.000"}, 422),
    ({"amount": "10000000.01"}, 422),
    ({"payer_name": " "}, 422),
])
def test_invalid_transfer(clients, changes, status):
    admin, user = clients
    admin.put(ADMIN, json=DRAFT)
    with respx.mock:
        assert user.post(NOTIFY, json={**TRANSFER, **changes}).status_code == status
        assert not respx.calls


def test_send_signature_content_link_and_cooldown(clients, monkeypatch):
    admin, user = clients
    admin.put(ADMIN, json={**DRAFT, "feishu_webhook_secret": "secret"})
    monkeypatch.setattr(recharge.time, "time", lambda: 1700000000)
    with respx.mock:
        webhook = respx.post(WEBHOOK).mock(return_value=httpx.Response(200, json={"code": 0}))
        assert user.post(NOTIFY, json=TRANSFER).status_code == 200
        duplicate = user.post(NOTIFY, json=TRANSFER)
        assert duplicate.status_code == 429
        assert duplicate.json()["detail"] == "提交过于频繁，请稍后再试"
    data = json.loads(webhook.calls.last.request.content)
    assert webhook.call_count == 1
    assert (data["timestamp"], data["sign"]) == ("1700000000", SIGNATURE)
    post = data["content"]["post"]["zh_cn"]
    assert post["title"] == "对公转账充值通知"
    assert post["content"][-1][0]["href"] == "https://auth.example/#/users/a-B?tab=quota"
    lines = "\n".join(row[0]["text"] for row in post["content"][:-1])
    for text in ("王小满 / maya / a-B", "¥2,000.00", "付款公司", "BA充值 00aB KWYZ", "财务部", "北京时间"):
        assert text in lines


def test_webhook_failures_allow_retry(clients, monkeypatch):
    admin, user = clients
    admin.put(ADMIN, json=DRAFT)
    monkeypatch.setattr(recharge, "public_service_url", lambda _: None)
    with respx.mock:
        webhook = respx.post(WEBHOOK).mock(side_effect=[
            httpx.Response(200, json={"code": 19021}),
            httpx.ConnectError("offline"),
            httpx.Response(503),
            httpx.Response(200, json={"StatusCode": 0}),
        ])
        for _ in range(3):
            response = user.post(NOTIFY, json=TRANSFER)
            assert response.status_code == 502
            assert "飞书通知发送失败" in response.json()["detail"]
        assert user.post(NOTIFY, json=TRANSFER).status_code == 200
    post = json.loads(webhook.calls.last.request.content)
    assert "sign" not in post
    assert all(row[0]["tag"] == "text" for row in post["content"]["post"]["zh_cn"]["content"])


def test_admin_test_uses_draft_without_saving(clients, monkeypatch):
    admin, _ = clients
    assert admin.post(f"{ADMIN}/test").status_code == 400
    admin.put(ADMIN, json={**DRAFT, "feishu_webhook_secret": "secret"})
    monkeypatch.setattr(recharge.time, "time", lambda: 1700000000)
    draft_url = "https://open.larksuite.com/open-apis/bot/v2/hook/draft"
    with respx.mock:
        draft = respx.post(draft_url).mock(return_value=httpx.Response(200, json={"code": 0}))
        saved = respx.post(WEBHOOK).mock(return_value=httpx.Response(200, json={"code": 0}))
        assert admin.post(f"{ADMIN}/test", json={"feishu_webhook_url": draft_url}).status_code == 200
        assert admin.post(f"{ADMIN}/test", json={
            "feishu_webhook_url": draft_url, "clear_feishu_webhook_secret": True,
        }).status_code == 200
        assert admin.post(f"{ADMIN}/test").status_code == 200
    assert json.loads(draft.calls[0].request.content)["sign"] == SIGNATURE
    assert "sign" not in json.loads(draft.calls[1].request.content)
    assert json.loads(saved.calls.last.request.content)["sign"] == SIGNATURE
    assert admin.get(ADMIN).json()["feishu_webhook_url"] == WEBHOOK

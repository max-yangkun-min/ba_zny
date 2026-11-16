"""问题反馈：用户提单、双方继续聊、图片、以及推送到 PA 的 webhook。

这里要守住的是四条边界：

1. 用户只查得到、看得到自己的反馈（不是查出来再判断，是压根查不到别人的）。
2. 只有管理员能看全部、回复、配置推送地址。
3. 图片只收静态位图，超限边写边停，失败不留孤儿文件。
4. 用户的提交永远先落库再谈推送——推送是额外的，不能反过来卡住反馈本身。
"""

from __future__ import annotations

import io
from pathlib import Path

from dataclasses import replace

import pytest
from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.server import deps, feedback_webhook
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_user_db
from blade_agent.server.feedback_store import (
    FeedbackError,
    FeedbackStore,
    thread_title,
)

pytestmark = pytest.mark.usefixtures("offline_app_runtime")


@pytest.fixture
def client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    return TestClient(create_app(workspace=workspace))


def _auth(user_id: str) -> dict[str, str]:
    db = get_user_db()
    if db.get_by_id(user_id) is None:
        db.ensure_casdoor_user(user_id, f"user-{user_id}")
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
        # 显式说"不是管理员"，否则首个无 role 的调用会被 bootstrap 成管理员。
        extra_claims={"is_admin": False},
    )
    return {"Authorization": f"Bearer {token}"}


def _admin(user_id: str = "admin") -> dict[str, str]:
    """管理员身份走 BO 的 role claim，和不带 claim 的普通用户区分开。

    不带任何 role 的 token 在 ``resolve_admin`` 里是"BO 没表态"，会被首个调用
    bootstrap 成管理员——那正是本地开发能产出管理员的方式，但它会让"普通用户
    不该用管理接口"这类断言失去意义。
    """
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
        extra_claims={"role": "admin"},
    )
    return {"Authorization": f"Bearer {token}"}


def _create(client: TestClient, user: str, body: str, images=None):
    files = images or []
    return client.post(
        "/api/feedback",
        data={"body": body},
        files=[
            ("files", (name, io.BytesIO(payload), mime))
            for name, payload, mime in files
        ],
        headers=_auth(user),
    )


def _capture_deliveries(monkeypatch: pytest.MonkeyPatch) -> list[dict[str, object]]:
    calls: list[dict[str, object]] = []

    async def fake_deliver(store, thread, message, *, event_type, with_links=False):
        calls.append({"thread": thread, "message": message, "type": event_type})

    monkeypatch.setattr(feedback_webhook, "deliver_in_background", fake_deliver)
    return calls


# ------------------------------------------------------------------ 数据层


def test_title_comes_from_the_first_non_empty_line() -> None:
    assert thread_title("\n\n  登录之后一直转圈\n第二行") == "登录之后一直转圈"
    assert thread_title("") == "图片反馈"


def test_store_keeps_users_apart(tmp_path: Path) -> None:
    store = FeedbackStore(tmp_path / ".sessions.db", tmp_path / "feedback")
    alice = store.create_thread(
        user_id="alice", user_name="Alice", body="我的问题", images=[]
    )
    store.create_thread(user_id="bob", user_name="Bob", body="别人问题", images=[])

    assert [t.id for t in store.list_user_threads("alice")] == [alice.id]
    assert {t.user_id for t in store.list_threads()} == {"alice", "bob"}
    with pytest.raises(FeedbackError):
        store.get_thread_for_user(alice.id, "bob")


def test_oversized_image_leaves_nothing_behind(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """超限要边写边停；先收完再检查等于让任何人都能用一次上传把磁盘写满。"""
    from blade_agent.server import feedback_store as store_module

    monkeypatch.setattr(store_module, "MAX_IMAGE_BYTES", 1024)
    store = FeedbackStore(tmp_path / ".sessions.db", tmp_path / "feedback")

    with pytest.raises(FeedbackError):
        store.create_thread(
            user_id="alice",
            user_name="Alice",
            body="带图",
            images=[("a.png", "image/png", io.BytesIO(b"x" * 8192))],
        )

    assert store.list_threads() == []
    assert (
        not (tmp_path / "feedback").exists()
        or list((tmp_path / "feedback").iterdir()) == []
    )


def test_svg_is_not_an_accepted_image(tmp_path: Path) -> None:
    """SVG 带脚本，进了反馈页就是在平台域里执行，白名单里不放它。"""
    store = FeedbackStore(tmp_path / ".sessions.db", tmp_path / "feedback")
    with pytest.raises(FeedbackError):
        store.create_thread(
            user_id="alice",
            user_name="Alice",
            body="",
            images=[("a.svg", "image/svg+xml", io.BytesIO(b"<svg/>"))],
        )


@pytest.mark.parametrize(
    "url",
    ["ftp://x/y", "javascript:alert(1)", "http://x y", "", "x"],
    ids=["ftp", "javascript", "space", "empty", "no-scheme"],
)
def test_webhook_urls_must_be_http(tmp_path: Path, url: str) -> None:
    store = FeedbackStore(tmp_path / ".sessions.db", tmp_path / "feedback")
    with pytest.raises(FeedbackError):
        store.add_webhook(label="", url=url)


def test_webhook_updates_clear_stale_errors(tmp_path: Path) -> None:
    store = FeedbackStore(tmp_path / ".sessions.db", tmp_path / "feedback")
    hook = store.add_webhook(label="PA", url="http://pa.local/api/push/abc")
    store.record_webhook_result(hook.id, sent_at=None, error="连接失败：ConnectError")

    updated = store.update_webhook(hook.id, url="http://pa.local/api/push/def")

    assert updated.last_error is None
    assert updated.url == "http://pa.local/api/push/def"


# ------------------------------------------------------------------ 接口层


def test_user_sees_only_own_feedback(client: TestClient) -> None:
    mine = _create(client, "alice", "支付之后白屏")
    assert mine.status_code == 200, mine.text
    _create(client, "bob", "别人的问题")

    listing = client.get("/api/feedback", headers=_auth("alice")).json()

    assert [item["title"] for item in listing["items"]] == ["支付之后白屏"]
    detail = client.get(
        f"/api/feedback/{mine.json()['thread_id']}", headers=_auth("bob")
    )
    assert detail.status_code == 404


def test_admin_sees_everything_and_replies(client: TestClient) -> None:
    created = _create(client, "alice", "导出按钮点不动").json()

    listing = client.get("/api/admin/feedback", headers=_admin()).json()
    assert [item["id"] for item in listing["items"]] == [created["thread_id"]]
    assert listing["unread"] == 1

    reply = client.post(
        f"/api/admin/feedback/{created['thread_id']}/messages",
        json={"body": "已经修复，请刷新再试"},
        headers=_admin(),
    )
    assert reply.status_code == 200, reply.text
    assert reply.json()["author_role"] == "admin"

    mine = client.get("/api/feedback", headers=_auth("alice")).json()
    assert mine["unread"] == 1
    detail = client.get(
        f"/api/feedback/{created['thread_id']}", headers=_auth("alice")
    ).json()
    assert [m["author_role"] for m in detail["messages"]] == ["user", "admin"]

    # 打开详情就是已读，再拉一次列表不再有红点。
    assert client.get("/api/feedback", headers=_auth("alice")).json()["unread"] == 0


def test_plain_user_cannot_use_admin_routes(client: TestClient) -> None:
    _create(client, "alice", "问题")
    assert client.get("/api/admin/feedback", headers=_auth("alice")).status_code == 403
    assert (
        client.post(
            "/api/admin/feedback/webhooks/all",
            json={"url": "http://pa.local/api/push/abc"},
            headers=_auth("alice"),
        ).status_code
        == 403
    )


def test_image_round_trips_and_is_scoped(client: TestClient) -> None:
    created = _create(
        client, "alice", "截图见附件", images=[("a.png", b"\x89PNG fake", "image/png")]
    )
    assert created.status_code == 200, created.text
    thread_id = created.json()["thread_id"]
    detail = client.get(f"/api/feedback/{thread_id}", headers=_auth("alice")).json()
    attachment = detail["messages"][0]["attachments"][0]

    ok = client.get(
        f"/api/feedback/{thread_id}/attachments/{attachment['id']}",
        headers=_auth("alice"),
    )
    assert ok.status_code == 200
    assert ok.content == b"\x89PNG fake"
    assert ok.headers["content-type"] == "image/png"

    assert (
        client.get(
            f"/api/feedback/{thread_id}/attachments/{attachment['id']}",
            headers=_auth("bob"),
        ).status_code
        == 404
    )


def test_closed_thread_stops_taking_replies(client: TestClient) -> None:
    thread_id = _create(client, "alice", "已经解决").json()["thread_id"]
    client.post(
        f"/api/admin/feedback/{thread_id}/status",
        json={"status": "closed"},
        headers=_admin(),
    )

    resp = client.post(
        f"/api/feedback/{thread_id}/messages",
        data={"body": "再补一句"},
        headers=_auth("alice"),
    )

    assert resp.status_code == 400


def test_create_and_reply_both_notify_webhooks(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = _capture_deliveries(monkeypatch)
    thread_id = _create(client, "alice", "第一个问题").json()["thread_id"]
    client.post(
        f"/api/feedback/{thread_id}/messages",
        data={"body": "再补充一张图"},
        headers=_auth("alice"),
    )
    client.post(
        f"/api/admin/feedback/{thread_id}/messages",
        json={"body": "收到"},
        headers=_admin(),
    )

    assert [call["type"] for call in calls] == [
        "feedback.created",
        "feedback.reply",
        "feedback.reply",
    ]


def test_webhook_payload_is_a_single_pa_event() -> None:
    thread = _thread_fixture()
    message = _message_fixture()
    payload = feedback_webhook.build_payload(
        thread, message, event_type="feedback.created"
    )

    # PA 用 source + message_id 去重：每条反馈消息必须有自己的 id。
    assert payload["message_id"] == message.id
    assert payload["source"] == "blade-feedback"
    assert payload["thread_id"] == thread.id
    assert "支付之后白屏" in str(payload["content"])
    assert "Alice" in str(payload["content"])


def test_webhook_content_carries_thread_link_and_image_links(monkeypatch) -> None:
    """通知里必须能直接看到图片和这条反馈：只说"附 N 张图"等于把图片弄丢了。"""
    from blade_agent.server.feedback_store import FeedbackAttachment

    monkeypatch.setenv("BLADE_PUBLIC_API_URL", "https://blade.example.com/")
    message = replace(
        _message_fixture(),
        attachments=(
            FeedbackAttachment(
                id="a1", filename="截图 1.png", mime="image/png", size=12
            ),
            FeedbackAttachment(
                id="a2", filename="error.webp", mime="image/webp", size=34
            ),
        ),
    )

    content = str(
        feedback_webhook.build_payload(
            _thread_fixture(),
            message,
            event_type="feedback.created",
            with_links=True,
            base_url="https://blade.example.com",
        )["content"]
    )

    # 接收方是管理员：链接必须走管理端接口，用户侧会按归属 404。
    assert "https://blade.example.com/api/admin/feedback/t1/attachments/a1" in content
    assert "https://blade.example.com/api/admin/feedback/t1/attachments/a2" in content
    assert "/api/feedback/t1/attachments" not in content
    # 站点根末尾的斜杠不能变成双斜杠；链接里也不放 token。
    assert "example.com//" not in content
    assert "token=" not in content
    assert "https://blade.example.com/admin?tab=feedback&thread=t1" in content
    # 只用 bearer token 的场合打不开，正文要说清楚，不能让管理员以为链接坏了。
    assert "已登录" in content


def test_webhook_content_keeps_the_page_hint_without_links() -> None:
    """没附链接时也要说清图片在哪看，不能只说"有 N 张图"却不给去处。"""
    from blade_agent.server.feedback_store import FeedbackAttachment

    message = replace(
        _message_fixture(),
        attachments=(
            FeedbackAttachment(id="a1", filename="x.png", mime="image/png", size=1),
        ),
    )

    content = str(
        feedback_webhook.build_payload(
            _thread_fixture(), message, event_type="feedback.created"
        )["content"]
    )

    assert "可在问题反馈页查看" in content
    assert "attachments/a1" not in content


def test_site_base_url_is_resolved_once_per_delivery(monkeypatch) -> None:
    """站点根会读 endpoints.json：每张图都重新解析就是每张图一次阻塞文件读。"""
    from blade_agent.server.feedback_store import FeedbackAttachment

    calls = 0

    def counting_base() -> str:
        nonlocal calls
        calls += 1
        return "https://blade.example.com"

    monkeypatch.setattr(feedback_webhook, "site_base_url", counting_base)
    message = replace(
        _message_fixture(),
        attachments=tuple(
            FeedbackAttachment(
                id=f"a{index}", filename=f"{index}.png", mime="image/png", size=1
            )
            for index in range(5)
        ),
    )

    payload = feedback_webhook.build_payload(
        _thread_fixture(),
        message,
        event_type="feedback.created",
        with_links=True,
        base_url=counting_base(),
    )

    assert calls == 1
    content = str(payload["content"])
    for index in range(5):
        assert f"attachments/a{index}" in content


def test_webhook_failure_is_recorded_not_raised(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """接收方挂了不能把已经存好的反馈变成失败。"""

    class BoomClient:
        def __init__(self, *args, **kwargs) -> None:
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args) -> None:
            return None

        async def post(self, url, json):
            raise feedback_webhook.httpx.ConnectError("boom")

    store = FeedbackStore(tmp_path / ".sessions.db", tmp_path / "feedback")
    hook = store.add_webhook(label="PA", url="http://pa.local/api/push/abc")
    monkeypatch.setattr(feedback_webhook.httpx, "AsyncClient", BoomClient)

    import asyncio

    asyncio.run(
        feedback_webhook.deliver(
            store, _thread_fixture(), _message_fixture(), event_type="feedback.created"
        )
    )

    saved = store.list_webhooks()[0]
    assert saved.id == hook.id
    assert saved.last_sent_at is None
    assert saved.last_error and "连接失败" in saved.last_error


def test_deps_exposes_a_configured_store() -> None:
    assert isinstance(deps.get_feedback_store(), FeedbackStore)


def _thread_fixture():
    from blade_agent.server.feedback_store import FeedbackThread

    return FeedbackThread(
        id="t1",
        user_id="alice",
        user_name="Alice",
        title="支付之后白屏",
        status="open",
        message_count=1,
        unread_for_user=0,
        unread_for_admin=1,
        created_at="2026-01-01T00:00:00+00:00",
        last_message_at="2026-01-01T00:00:00+00:00",
        updated_at="2026-01-01T00:00:00+00:00",
    )


def _message_fixture():
    from blade_agent.server.feedback_store import FeedbackMessage

    return FeedbackMessage(
        id="m1",
        thread_id="t1",
        author_id="alice",
        author_name="Alice",
        author_role="user",
        body="支付之后白屏了",
        created_at="2026-01-01T00:00:00+00:00",
    )

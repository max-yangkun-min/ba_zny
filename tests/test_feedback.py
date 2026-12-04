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
from blade_agent.server import deps, feedback_share, feedback_webhook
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


def _shared_attachment(client: TestClient) -> tuple[str, str]:
    """建一条带图的反馈，返回 (thread_id, attachment_id)。"""
    created = _create(
        client, "alice", "截图见附件", images=[("a.png", b"\x89PNG fake", "image/png")]
    )
    thread_id = created.json()["thread_id"]
    detail = client.get(f"/api/feedback/{thread_id}", headers=_auth("alice")).json()
    return thread_id, detail["messages"][0]["attachments"][0]["id"]


def _share_credential(thread_id: str, attachment_id: str) -> str:
    from blade_agent.server.service_auth import _load_or_create_key

    return feedback_share.issue(thread_id, attachment_id, key=_load_or_create_key())


def test_share_credential_reads_the_attachment_without_login(
    client: TestClient,
) -> None:
    """沙盒/IM 接收方没有 cookie：凭据本身就是授权。"""
    thread_id, attachment_id = _shared_attachment(client)

    response = client.get(
        f"/api/feedback/share/{_share_credential(thread_id, attachment_id)}"
    )

    assert response.status_code == 200
    assert response.content == b"\x89PNG fake"
    assert response.headers["content-type"] == "image/png"
    assert response.headers["x-content-type-options"] == "nosniff"
    assert "max-age=" in response.headers["cache-control"]


def test_share_credential_does_not_grant_account_access(client: TestClient) -> None:
    """凭据只能读那一张图：不能当身份去读详情、也不能进管理端。"""
    thread_id, attachment_id = _shared_attachment(client)
    credential = _share_credential(thread_id, attachment_id)

    assert (
        client.get(f"/api/feedback/{thread_id}", headers=_auth("bob")).status_code
        == 404
    )
    # 把凭据放进 Authorization 也不会被当成账号 token。
    assert (
        client.get(
            f"/api/feedback/{thread_id}",
            headers={"Authorization": f"Bearer {credential}"},
        ).status_code
        == 401
    )
    assert (
        client.get(
            f"/api/admin/feedback/{thread_id}",
            headers={"Authorization": f"Bearer {credential}"},
        ).status_code
        == 401
    )


def test_share_credential_only_reaches_its_own_attachment(client: TestClient) -> None:
    """同一条消息里的别的附件不能被这条凭据读到（凭据写死了 id）。"""
    thread_id, attachment_id = _shared_attachment(client)
    credential = _share_credential(thread_id, "another-attachment")

    assert client.get(f"/api/feedback/share/{credential}").status_code == 404
    # 指向真实附件的那条仍然可用。
    assert (
        client.get(
            f"/api/feedback/share/{_share_credential(thread_id, attachment_id)}"
        ).status_code
        == 200
    )


def test_share_endpoint_is_not_shadowed_by_the_thread_route(client: TestClient) -> None:
    """`/api/feedback/share/...` 不能被 `/api/feedback/{thread_id}` 抢走。"""
    thread_id, attachment_id = _shared_attachment(client)

    response = client.get(
        f"/api/feedback/share/{_share_credential(thread_id, attachment_id)}"
    )

    assert response.status_code == 200
    assert response.headers["content-type"] == "image/png"


@pytest.mark.parametrize(
    "credential",
    ["garbage", "ba-purpose-v1.runtime.abc", "blade_sk_abc"],
)
def test_non_share_credentials_are_rejected(
    client: TestClient, credential: str
) -> None:
    assert client.get(f"/api/feedback/share/{credential}").status_code == 404


def test_expired_share_credential_is_rejected(client: TestClient) -> None:
    from blade_agent.server.service_auth import _load_or_create_key

    thread_id, attachment_id = _shared_attachment(client)
    expired = feedback_share.issue(
        thread_id, attachment_id, key=_load_or_create_key(), ttl_seconds=1, now=1_000
    )

    assert client.get(f"/api/feedback/share/{expired}").status_code == 404


def test_deleted_attachment_invalidates_the_credential(
    client: TestClient, tmp_path: Path
) -> None:
    """凭据不落库：附件没了就必须失效，不能靠凭据自身"记着"。"""
    thread_id, attachment_id = _shared_attachment(client)
    credential = _share_credential(thread_id, attachment_id)
    assert client.get(f"/api/feedback/share/{credential}").status_code == 200

    store = deps.get_feedback_store()
    attachment, path = store.get_attachment(thread_id, attachment_id)
    path.unlink()

    assert client.get(f"/api/feedback/share/{credential}").status_code == 404


def test_user_list_is_paginated(client: TestClient) -> None:
    """分页在服务端：客户端拿到 20 条之外还得知道总共有多少条。"""
    for index in range(25):
        _create(client, "alice", f"第 {index} 个问题")

    first = client.get("/api/feedback?page=1", headers=_auth("alice")).json()
    second = client.get("/api/feedback?page=2", headers=_auth("alice")).json()

    assert first["total"] == 25
    assert first["page_size"] == 20
    assert len(first["items"]) == 20
    assert len(second["items"]) == 5
    assert {item["id"] for item in first["items"]}.isdisjoint(
        {item["id"] for item in second["items"]}
    )


def test_admin_list_is_paginated_and_keeps_the_status_filter(
    client: TestClient,
) -> None:
    for index in range(22):
        _create(client, "alice", f"第 {index} 个问题")
    closed_id = client.get("/api/admin/feedback", headers=_admin()).json()["items"][0][
        "id"
    ]
    client.post(
        f"/api/admin/feedback/{closed_id}/status",
        json={"status": "closed"},
        headers=_admin(),
    )

    page = client.get("/api/admin/feedback?page=2", headers=_admin()).json()
    assert page["total"] == 22
    assert len(page["items"]) == 2

    closed = client.get("/api/admin/feedback?status=closed", headers=_admin()).json()
    assert closed["total"] == 1
    assert [item["id"] for item in closed["items"]] == [closed_id]


def test_page_bounds_are_enforced(client: TestClient) -> None:
    """页码/条数越界要报错，不能安静地当成第一页或无限大。"""
    headers = _auth("alice")

    assert client.get("/api/feedback?page=0", headers=headers).status_code == 422
    assert client.get("/api/feedback?page_size=0", headers=headers).status_code == 422
    assert client.get("/api/feedback?page_size=101", headers=headers).status_code == 422


def test_pages_do_not_repeat_threads_with_equal_timestamps(
    client: TestClient,
) -> None:
    """同一时刻的多条线程：翻页不能重复或漏掉（排序要带稳定的第二键）。"""
    import sqlalchemy as sa

    from blade_agent.server.db_models import FeedbackThreadRow

    for index in range(6):
        _create(client, "alice", f"同一时刻 {index}")

    store = deps.get_feedback_store()
    with store._sessionmaker() as s:  # noqa: SLF001 - 测试要造"时间完全相同"的数据
        s.execute(
            sa.update(FeedbackThreadRow).values(
                last_message_at="2026-01-01T00:00:00+00:00"
            )
        )
        s.commit()

    seen: list[str] = []
    for page in (1, 2, 3):
        payload = client.get(
            f"/api/feedback?page={page}&page_size=2", headers=_auth("alice")
        ).json()
        seen.extend(item["id"] for item in payload["items"])

    assert len(seen) == 6
    assert len(set(seen)) == 6


def test_page_url_is_optional_and_round_trips(client: TestClient) -> None:
    """问题页面是选填项：不填照常提交，填了就跟着线程一起返回。"""
    without = _create(client, "alice", "没填页面的问题").json()["thread_id"]
    assert (
        client.get(f"/api/feedback/{without}", headers=_auth("alice")).json()[
            "page_url"
        ]
        == ""
    )

    created = client.post(
        "/api/feedback",
        data={
            "body": "在发布页点保存报错",
            "page_url": "https://blade.example.com/apps/42/edit",
        },
        headers=_auth("alice"),
    )
    thread_id = created.json()["thread_id"]

    detail = client.get(f"/api/feedback/{thread_id}", headers=_auth("alice")).json()
    assert detail["page_url"] == "https://blade.example.com/apps/42/edit"
    # 管理员侧看到的是同一个值
    assert (
        client.get(f"/api/admin/feedback/{thread_id}", headers=_admin()).json()[
            "page_url"
        ]
        == "https://blade.example.com/apps/42/edit"
    )


@pytest.mark.parametrize(
    "page_url",
    [
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "blade.example.com/apps",
        "https://",
        "https://example.com/a b",
        "http://[",
        "https://example.com:bad",
        "https://example.com:99999",
        "https://@",
        "https://user@",
        "https://:80",
        "https://%zz",
    ],
)
def test_page_url_rejects_non_http_values(client: TestClient, page_url: str) -> None:
    """这个值会变成可点链接和推送正文，伪协议必须在入库前挡掉。"""
    response = client.post(
        "/api/feedback",
        data={"body": "问题", "page_url": page_url},
        headers=_auth("alice"),
    )

    assert response.status_code == 400


def test_page_url_accepts_unicode_host(client: TestClient) -> None:
    """浏览器接受中文域名，校验不能把它当成非法地址。"""
    response = client.post(
        "/api/feedback",
        data={"body": "问题", "page_url": "https://例え.jp/a"},
        headers=_auth("alice"),
    )

    assert response.status_code == 200
    detail = client.get(
        f"/api/feedback/{response.json()['thread_id']}", headers=_auth("alice")
    ).json()
    assert detail["page_url"] == "https://例え.jp/a"


def test_webhook_content_carries_the_page_url() -> None:
    from dataclasses import replace

    thread = replace(
        _thread_fixture(), page_url="https://blade.example.com/apps/42/edit"
    )

    content = str(
        feedback_webhook.build_payload(
            thread, _message_fixture(), event_type="feedback.created"
        )["content"]
    )

    assert "问题页面：https://blade.example.com/apps/42/edit" in content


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

    # 接收方可能是沙盒里的智能体：图片必须用分享凭据，账号接口会 401。
    assert "https://blade.example.com/api/feedback/share/ba-share-v1." in content
    assert "/api/admin/feedback/t1/attachments" not in content
    assert "/api/feedback/t1/attachments" not in content
    # 两张图各有各的凭据，不能用一条读另一张。
    urls = [line for line in content.splitlines() if "/api/feedback/share/" in line]
    assert len(urls) == 2
    assert urls[0] != urls[1]
    # 站点根末尾的斜杠不能变成双斜杠；链接里也不放 token。
    assert "example.com//" not in content
    assert "token=" not in content
    assert "https://blade.example.com/admin?tab=feedback&thread=t1" in content
    # 只用 bearer token 的场合打不开，正文要说清楚，不能让管理员以为链接坏了。
    assert "已登录" in content


def test_webhook_image_links_are_usable_without_any_login(client: TestClient) -> None:
    """端到端的一条：从通知正文里取出图片链接，裸 curl 式请求就能拿到图。

    这是 #4588 的核心诉求——沙盒智能体和外部 IM 没有 cookie，用账号接口的链接必然 401。
    """
    created = _create(
        client, "alice", "白屏截图", images=[("shot.png", b"\x89PNG body", "image/png")]
    )
    thread_id = created.json()["thread_id"]
    store = deps.get_feedback_store()
    thread = store.get_thread(thread_id)
    message = store.list_messages(thread_id)[0]

    content = str(
        feedback_webhook.build_payload(
            thread, message, event_type="feedback.created", with_links=True
        )["content"]
    )
    link = next(line for line in content.splitlines() if "/api/feedback/share/" in line)
    path = link.split("127.0.0.1:8020", 1)[-1] if "127.0.0.1:8020" in link else link

    response = client.get(path)  # 不带任何 header / cookie

    assert response.status_code == 200
    assert response.content == b"\x89PNG body"
    assert response.headers["content-type"] == "image/png"


def test_webhook_image_links_do_not_carry_account_credentials() -> None:
    """正文里出现任何账号 token 都是泄露：凭据必须是独立的分享凭据。"""
    from blade_agent.server.feedback_store import FeedbackAttachment

    message = replace(
        _message_fixture(),
        attachments=(
            FeedbackAttachment(id="a1", filename="x.png", mime="image/png", size=1),
        ),
    )

    content = str(
        feedback_webhook.build_payload(
            _thread_fixture(), message, event_type="feedback.created", with_links=True
        )["content"]
    )

    assert "token=" not in content
    assert "Bearer" not in content
    assert "ba-purpose-v1." not in content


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
    urls = [
        line
        for line in str(payload["content"]).splitlines()
        if "/api/feedback/share/" in line
    ]
    assert len(urls) == 5
    assert len(set(urls)) == 5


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


def test_feedback_kind_and_explicit_conversation_consent(client):
    index = deps.get_engine().session_manager.index
    index.create("own-feedback-session", "owned", user_id="owner")
    index.create("someone-else-session", "private", user_id="another-user")

    def submit(kind, session_id):
        return client.post(
            "/api/feedback",
            data={"body": "具体建议", "kind": kind, "session_id": session_id},
            headers=_auth("owner"),
        )

    assert submit("feature", "someone-else-session").status_code == 404
    assert submit("bogus", "own-feedback-session").status_code == 422
    response = submit("feature", "own-feedback-session")
    assert response.status_code == 200, response.text
    assert _create(client, "owner", "旧客户端反馈").status_code == 200

    result = client.get("/api/admin/feedback?kind=feature", headers=_admin()).json()
    assert result["kind_counts"] == {"feature": 1}
    assert result["total"] == 1
    assert result["items"][0]["kind"] == "feature"
    assert result["items"][0]["session_id"] == "own-feedback-session"
    unfiltered = client.get("/api/admin/feedback", headers=_admin()).json()
    assert unfiltered["total"] == 2
    assert any(item["kind"] is None for item in unfiltered["items"])


def test_runtime_credential_can_submit_feedback_without_a_conversation(client):
    from blade_agent.server.purpose_credentials import seal
    from blade_agent.server.service_auth import _load_or_create_key

    token = _auth("owner")["Authorization"].removeprefix("Bearer ")
    runtime = seal(_load_or_create_key(), "runtime", token)
    headers = {"Authorization": f"Bearer {runtime}"}
    deps.get_engine().session_manager.index.create("own-session", "owned", user_id="owner")

    attached = client.post(
        "/api/feedback", data={"body": "具体建议", "session_id": "own-session"}, headers=headers
    )
    assert attached.status_code == 403
    plain = client.post("/api/feedback", data={"body": "普通反馈"}, headers=headers)
    assert plain.status_code == 200, plain.text

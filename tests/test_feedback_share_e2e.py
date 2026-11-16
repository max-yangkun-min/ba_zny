"""#4592：通知正文里的图片链接，在没有任何登录态时就能取到图。

这是 #4588 的整体验收项。前面几个用例各自验证签发、解析、路由，这里把它们串成
一条真实链路：提交带图反馈 → 拼出通知正文 → 从正文里取出链接 → **不带任何
header / cookie** 请求 → 拿到同一份字节。

沙盒里的智能体和外部 IM 接收方就是这种请求方式（`BLADE_API_TOKEN` 走 header，
但分享链接根本不需要它）。用账号接口的链接在这一步必然 401，这正是本项存在的理由。
"""

from __future__ import annotations

import io
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.server import deps, feedback_webhook
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_user_db

pytestmark = pytest.mark.usefixtures("offline_app_runtime")

IMAGE_BYTES = b"\x89PNG\r\n\x1a\n-real-bytes"


@pytest.fixture
def client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    return TestClient(create_app(workspace=workspace))


def _auth(sub: str, *, admin: bool = False) -> dict[str, str]:
    db = get_user_db()
    if db.get_by_id(sub) is None:
        db.ensure_casdoor_user(sub, f"user-{sub}")
    claims = {"role": "admin"} if admin else {"is_admin": False}
    token = get_current_auth_harness().issue_token(
        sub=sub, preferred_username=sub, extra_claims=claims
    )
    return {"Authorization": f"Bearer {token}"}


def _create_with_image(client: TestClient) -> str:
    response = client.post(
        "/api/feedback",
        data={"body": "白屏截图"},
        files=[("files", ("shot.png", io.BytesIO(IMAGE_BYTES), "image/png"))],
        headers=_auth("alice"),
    )
    assert response.status_code == 200, response.text
    return response.json()["thread_id"]


def _notification_content(thread_id: str) -> str:
    """和真实投递走同一个函数，避免用另一个拼装器造出"测试里通过"的正文。"""
    store = deps.get_feedback_store()
    thread = store.get_thread(thread_id)
    assert thread is not None
    message = store.list_messages(thread_id)[0]
    return str(
        feedback_webhook.build_payload(
            thread, message, event_type="feedback.created", with_links=True
        )["content"]
    )


def _attachment_path(content: str) -> str:
    link = next(line for line in content.splitlines() if "/api/feedback/share/" in line)
    # 本地拓扑下站点根是 127.0.0.1:8020；TestClient 只吃路径部分。
    return link.split("127.0.0.1:8020", 1)[-1] if "127.0.0.1:8020" in link else link


def test_notification_image_link_works_without_any_login(client: TestClient) -> None:
    thread_id = _create_with_image(client)
    path = _attachment_path(_notification_content(thread_id))

    response = client.get(path)  # 故意不带 Authorization、不带 cookie

    assert response.status_code == 200
    assert response.content == IMAGE_BYTES
    assert response.headers["content-type"] == "image/png"


def test_notification_credential_cannot_be_used_as_an_account(
    client: TestClient,
) -> None:
    """凭据读得了图，但读不了详情、进不了管理端——它不产生身份。"""
    thread_id = _create_with_image(client)
    path = _attachment_path(_notification_content(thread_id))
    credential = path.rsplit("/", 1)[-1]
    as_token = {"Authorization": f"Bearer {credential}"}

    assert client.get(f"/api/feedback/{thread_id}", headers=as_token).status_code == 401
    assert (
        client.get(f"/api/admin/feedback/{thread_id}", headers=as_token).status_code
        == 401
    )
    # 对照：真正的管理员能读，说明上面的 401 不是环境问题。
    assert (
        client.get(
            f"/api/admin/feedback/{thread_id}", headers=_auth("boss", admin=True)
        ).status_code
        == 200
    )


def test_share_link_works_over_real_http(tmp_path: Path) -> None:
    """真的起一个 uvicorn 再请求：分享链接不依赖 TestClient 的进程内身份。

    沙盒和 BA 常常不在同一台机器，TestClient 那种"同进程"证明不了跨机可用；
    这里至少证明它不依赖任何进程内登录态，裸 HTTP 请求就能取图。
    """
    import threading
    import time

    import httpx
    import uvicorn

    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace)
    server = uvicorn.Server(
        uvicorn.Config(app, host="127.0.0.1", port=0, log_level="error")
    )
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        deadline = time.monotonic() + 30
        while not server.started and time.monotonic() < deadline:
            time.sleep(0.05)
        assert server.started, "uvicorn did not start"
        port = next(int(sock.getsockname()[1]) for sock in server.servers[0].sockets)
        base = f"http://127.0.0.1:{port}"
        created = httpx.post(
            f"{base}/api/feedback",
            data={"body": "白屏截图"},
            files=[("files", ("shot.png", io.BytesIO(IMAGE_BYTES), "image/png"))],
            headers=_auth("alice"),
            timeout=30,
        )
        assert created.status_code == 200, created.text
        thread_id = created.json()["thread_id"]

        store = deps.get_feedback_store()
        feedback_thread = store.get_thread(thread_id)
        assert feedback_thread is not None
        message = store.list_messages(thread_id)[0]
        content = str(
            feedback_webhook.build_payload(
                feedback_thread,
                message,
                event_type="feedback.created",
                with_links=True,
            )["content"]
        )
        link = next(
            line for line in content.splitlines() if "/api/feedback/share/" in line
        )
        # 只取路径拼到真实端口上：站点根来自部署配置，和测试里随机端口无关。
        path = link.split("/api/feedback/share/", 1)[1]
        response = httpx.get(f"{base}/api/feedback/share/{path}", timeout=30)

        assert response.status_code == 200
        assert response.content == IMAGE_BYTES
        assert response.headers["content-type"] == "image/png"
    finally:
        server.should_exit = True
        thread.join(timeout=10)


def test_credential_stops_working_after_expiry(client: TestClient) -> None:
    """过期后同一个链接失效，不会因为浏览器已登录而成功。"""
    from blade_agent.server import feedback_share
    from blade_agent.server.service_auth import _load_or_create_key

    thread_id = _create_with_image(client)
    store = deps.get_feedback_store()
    attachment = store.list_messages(thread_id)[0].attachments[0]
    expired = feedback_share.issue(
        thread_id, attachment.id, key=_load_or_create_key(), ttl_seconds=1, now=1_000
    )

    assert client.get(f"/api/feedback/share/{expired}").status_code == 404
    # 即使这次请求带着合法登录 cookie 也还是 404：分享路由不读账号身份。
    assert (
        client.get(
            f"/api/feedback/share/{expired}",
            headers=_auth("alice"),
        ).status_code
        == 404
    )

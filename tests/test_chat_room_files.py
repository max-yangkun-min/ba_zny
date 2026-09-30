"""群文件。

文件归群，不归任何人的工作区。这里要守住的：文件名是平面的（路径穿越无从表达）、
上传同时在消息流里留痕、非成员一律拿不到、删房间连存储一起清。
"""

from __future__ import annotations

import io
import threading
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.host.chat_rooms import (
    ChatRoomFileStore,
    ChatRoomFileTooLarge,
    safe_file_name,
)
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_user_db


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


# -- 文件名规范化 -----------------------------------------------------------


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("report.pdf", "report.pdf"),
        ("../../etc/passwd", "passwd"),
        ("a/b/c.txt", "c.txt"),
        (r"C:\\temp\\x.doc", "x.doc"),
        ("  spaced name.txt  ", "spaced name.txt"),
        ("季度报告（终稿）.xlsx", "季度报告（终稿）.xlsx"),
        ("...hidden", "hidden"),
        ("a\x00b.txt", "a-b.txt"),
    ],
    ids=[
        "plain",
        "traversal",
        "posix-path",
        "windows-path",
        "trim",
        "cjk-parens",
        "leading-dots",
        "control-char",
    ],
)
def test_file_names_are_flattened(raw: str, expected: str) -> None:
    """危险的东西在规范化之后不可能残留，所以不需要再单独挡一遍。"""
    assert safe_file_name(raw) == expected


def test_empty_name_is_rejected(tmp_path: Path) -> None:
    from blade_agent.host.chat_rooms import ChatRoomFileError

    with pytest.raises(ChatRoomFileError):
        safe_file_name("///")


def test_long_name_keeps_its_extension() -> None:
    name = safe_file_name("x" * 300 + ".pdf")
    assert name.endswith(".pdf")
    assert len(name) <= 120


# -- 存储 -------------------------------------------------------------------


def test_oversized_upload_leaves_nothing_behind(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """超限要边写边停，而不是收完再检查——否则任何人都能用一次上传把磁盘写满。"""
    from blade_agent.host.chat_rooms import files as files_module

    monkeypatch.setattr(files_module, "MAX_FILE_BYTES", 1024)
    store = ChatRoomFileStore(tmp_path)

    with pytest.raises(ChatRoomFileTooLarge):
        store.save("room_1", "big.bin", io.BytesIO(b"x" * 4096))

    assert store.list("room_1") == []
    assert list(store.room_dir("room_1").iterdir()) == []


def test_same_name_replaces(tmp_path: Path) -> None:
    """群里发第二版就是要替掉第一版。"""
    store = ChatRoomFileStore(tmp_path)
    store.save("room_1", "a.txt", io.BytesIO(b"v1"))
    store.save("room_1", "a.txt", io.BytesIO(b"version two"))

    files = store.list("room_1")

    assert [f.name for f in files] == ["a.txt"]
    assert files[0].size == len(b"version two")


def test_concurrent_uploads_of_the_same_name_do_not_collide(tmp_path: Path) -> None:
    """两个人同时传同名文件不能互相踩。

    回归：临时文件名写成固定的 ``.<name>.part`` 时，两个请求开同一个路径——一个
    把另一个的内容截断，先完成的那次 ``replace`` 又把路径搬走，后一个直接
    FileNotFoundError，发布出来的目标内容还可能是交错的。
    """
    store = ChatRoomFileStore(tmp_path)
    errors: list[str] = []
    bodies = [bytes([65 + i]) * 4096 for i in range(8)]

    def upload(body: bytes) -> None:
        try:
            store.save("room_1", "same.bin", io.BytesIO(body))
        except Exception as exc:  # noqa: BLE001 - 这里就是要收集任何异常
            errors.append(repr(exc))

    threads = [threading.Thread(target=upload, args=(body,)) for body in bodies]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert errors == []
    # 最终内容必须是某一整份，不能是几次写入交错的产物。
    final = store.path_of("room_1", "same.bin").read_bytes()
    assert final in bodies
    # 临时文件不能留在房间里。
    assert [p.name for p in store.room_dir("room_1").iterdir() if ".part" in p.name] == []


def test_files_are_isolated_per_room(tmp_path: Path) -> None:
    store = ChatRoomFileStore(tmp_path)
    store.save("room_1", "a.txt", io.BytesIO(b"one"))
    store.save("room_2", "b.txt", io.BytesIO(b"two"))

    assert [f.name for f in store.list("room_1")] == ["a.txt"]
    assert [f.name for f in store.list("room_2")] == ["b.txt"]


def test_purge_room_removes_everything(tmp_path: Path) -> None:
    store = ChatRoomFileStore(tmp_path)
    store.save("room_1", "a.txt", io.BytesIO(b"one"))

    store.purge_room("room_1")

    assert store.list("room_1") == []


# -- REST -------------------------------------------------------------------


@pytest.fixture
def client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    return TestClient(create_app(workspace=workspace, skills_path=skills))


def _auth(user_id: str) -> dict[str, str]:
    db = get_user_db()
    if db.get_by_id(user_id) is None:
        db.ensure_casdoor_user(user_id, f"user-{user_id}")
    # 邀请要过 ``resolve_member_ids`` 的同组织校验，测试用户得有归属组织，
    # 否则加人一律 403。
    db.set_org_ids({user_id: "test-org"})
    token = get_current_auth_harness().issue_token(
        sub=user_id, preferred_username=f"user-{user_id}"
    )
    return {"Authorization": f"Bearer {token}"}


def _room(client: TestClient, user: str = "alice") -> str:
    return client.post("/api/rooms", json={"name": "群"}, headers=_auth(user)).json()["id"]


def _join_user(client: TestClient, room_id: str, actor: str, target: str) -> None:
    """把 target 拉进房间。

    先给 target 建好本地用户行再发邀请：邀请走 ``resolve_member_ids``，它只认
    花名册/本地 users 表里真实存在的人，没建过的人会返回 404——真实场景里被邀的
    都是已经在组织里的同事，测试也要先把这一步补上。
    """
    _auth(target)
    resp = client.post(
        f"/api/rooms/{room_id}/members/users",
        json={"user_id": target},
        headers=_auth(actor),
    )
    assert resp.status_code == 200, resp.text


def _upload(client: TestClient, room_id: str, user: str, name: str, body: bytes):
    return client.post(
        f"/api/rooms/{room_id}/files",
        files={"file": (name, io.BytesIO(body), "text/plain")},
        headers=_auth(user),
    )


def test_upload_shows_up_in_both_the_file_space_and_the_stream(
    client: TestClient,
) -> None:
    """只存不发群里没人知道；只发不存点开是空的。两件事必须一起做。"""
    room_id = _room(client)

    resp = _upload(client, room_id, "alice", "report.txt", b"hello")
    assert resp.status_code == 200, resp.text

    files = client.get(f"/api/rooms/{room_id}/files", headers=_auth("alice")).json()[
        "items"
    ]
    messages = client.get(
        f"/api/rooms/{room_id}/messages", headers=_auth("alice")
    ).json()["items"]

    assert [f["name"] for f in files] == ["report.txt"]
    assert messages[-1]["attachments"] == [{"name": "report.txt", "size": 5}]


def test_attachment_survives_both_channels(client: TestClient) -> None:
    """上传回执里的那条消息和历史拉取到的必须逐字段相同。"""
    room_id = _room(client)

    live = _upload(client, room_id, "alice", "a.txt", b"x").json()["message"]
    history = client.get(
        f"/api/rooms/{room_id}/messages", headers=_auth("alice")
    ).json()["items"][-1]

    assert live == history


def test_download_returns_the_bytes(client: TestClient) -> None:
    room_id = _room(client)
    _upload(client, room_id, "alice", "a.txt", b"payload")

    resp = client.get(f"/api/rooms/{room_id}/files/a.txt", headers=_auth("alice"))

    assert resp.status_code == 200
    assert resp.content == b"payload"


def test_non_member_cannot_touch_room_files(client: TestClient) -> None:
    room_id = _room(client)
    _upload(client, room_id, "alice", "a.txt", b"secret")

    assert (
        client.get(f"/api/rooms/{room_id}/files", headers=_auth("mallory")).status_code
        == 404
    )
    assert (
        client.get(
            f"/api/rooms/{room_id}/files/a.txt", headers=_auth("mallory")
        ).status_code
        == 404
    )
    assert _upload(client, room_id, "mallory", "evil.txt", b"x").status_code == 404


def test_traversal_name_lands_flat(client: TestClient) -> None:
    room_id = _room(client)

    _upload(client, room_id, "alice", "../../escape.txt", b"x")
    files = client.get(f"/api/rooms/{room_id}/files", headers=_auth("alice")).json()[
        "items"
    ]

    assert [f["name"] for f in files] == ["escape.txt"]


def test_missing_file_is_404(client: TestClient) -> None:
    room_id = _room(client)

    resp = client.get(f"/api/rooms/{room_id}/files/nope.txt", headers=_auth("alice"))

    assert resp.status_code == 404


def test_any_member_may_delete(client: TestClient) -> None:
    """群文件是共享材料不是私产；删错重传就是。"""
    room_id = _room(client)
    _join_user(client, room_id, "alice", "bob")
    _upload(client, room_id, "alice", "a.txt", b"x")

    resp = client.delete(f"/api/rooms/{room_id}/files/a.txt", headers=_auth("bob"))

    assert resp.status_code == 200
    assert resp.json()["deleted"] is True


def test_deleting_the_room_purges_its_files(client: TestClient) -> None:
    room_id = _room(client)
    _upload(client, room_id, "alice", "a.txt", b"x")

    client.delete(f"/api/rooms/{room_id}", headers=_auth("alice"))

    assert client.get(
        f"/api/rooms/{room_id}/files", headers=_auth("alice")
    ).status_code == 404


def test_existing_sqlite_db_gets_the_attachment_column(tmp_path: Path) -> None:
    """老库补列。

    回归：SQLite 走的是 ``create_all``，alembic 只对 PG 生效，而 ``create_all``
    不会给已存在的表加列。加 ``attachments_json`` 时漏了 ``db.py`` 里的补列逻辑，
    结果任何在此之前建过群的部署，发一条消息就
    "table chat_room_message has no column named attachments_json"，整个群聊哑掉。

    这里手工造一张缺列的旧表，再让正常的建库流程跑一遍。
    """
    import sqlite3

    from blade_agent.host import db as db_module
    from blade_agent.host.chat_rooms import ChatRoomStore

    db_path = tmp_path / "legacy.sqlite"
    with sqlite3.connect(db_path) as conn:
        conn.execute(
            "CREATE TABLE chat_room_message ("
            " id TEXT PRIMARY KEY, room_id TEXT NOT NULL, seq INTEGER NOT NULL,"
            " author_member_id TEXT NOT NULL, text TEXT NOT NULL DEFAULT '',"
            " mentions_json TEXT NOT NULL DEFAULT '[]',"
            " in_reply_to_seq INTEGER, created_at TEXT NOT NULL)"
        )
    db_module.dispose_all()

    store = ChatRoomStore(db_path)
    room = store.create_room(name="老库", created_by="alice")
    member = store.find_user_member(room.id, "alice")
    assert member is not None
    message = store.append_message(
        room_id=room.id, author_member_id=member.id, text="能发出去"
    )

    assert message.seq == 1
    assert store.list_messages(room.id, after=0)[0].text == "能发出去"


# -- 共享大屏 ---------------------------------------------------------------


def test_stage_starts_empty(client: TestClient) -> None:
    room_id = _room(client)

    room = client.get(f"/api/rooms/{room_id}", headers=_auth("alice")).json()

    assert room["stage"] is None


def test_showing_a_file_announces_it(client: TestClient) -> None:
    """抢得动，但要打招呼——换手必须在消息流里留下痕迹。"""
    room_id = _room(client)
    _upload(client, room_id, "alice", "报告.pdf", b"%PDF-")

    resp = client.post(
        f"/api/rooms/{room_id}/stage",
        json={"file_name": "报告.pdf"},
        headers=_auth("alice"),
    )
    assert resp.status_code == 200, resp.text

    room = client.get(f"/api/rooms/{room_id}", headers=_auth("alice")).json()
    messages = client.get(
        f"/api/rooms/{room_id}/messages", headers=_auth("alice")
    ).json()["items"]

    assert room["stage"]["file_name"] == "报告.pdf"
    assert "报告.pdf" in messages[-1]["text"]


def test_anyone_may_take_over_the_stage(client: TestClient) -> None:
    room_id = _room(client)
    _join_user(client, room_id, "alice", "bob")
    _upload(client, room_id, "alice", "a.txt", b"a")
    _upload(client, room_id, "bob", "b.txt", b"b")
    client.post(
        f"/api/rooms/{room_id}/stage", json={"file_name": "a.txt"}, headers=_auth("alice")
    )

    client.post(
        f"/api/rooms/{room_id}/stage", json={"file_name": "b.txt"}, headers=_auth("bob")
    )
    room = client.get(f"/api/rooms/{room_id}", headers=_auth("bob")).json()

    assert room["stage"]["file_name"] == "b.txt"


def test_clearing_the_stage(client: TestClient) -> None:
    room_id = _room(client)
    _upload(client, room_id, "alice", "a.txt", b"a")
    client.post(
        f"/api/rooms/{room_id}/stage", json={"file_name": "a.txt"}, headers=_auth("alice")
    )

    client.post(f"/api/rooms/{room_id}/stage", json={"file_name": ""}, headers=_auth("alice"))
    room = client.get(f"/api/rooms/{room_id}", headers=_auth("alice")).json()

    assert room["stage"] is None


def test_cannot_show_a_missing_file(client: TestClient) -> None:
    """放一个不存在的文件上屏，大屏会一直指着空的，比什么都不显示更困惑。"""
    room_id = _room(client)

    resp = client.post(
        f"/api/rooms/{room_id}/stage",
        json={"file_name": "并不存在.pdf"},
        headers=_auth("alice"),
    )

    assert resp.status_code == 404


def test_deleting_the_shown_file_clears_the_stage(client: TestClient) -> None:
    room_id = _room(client)
    _upload(client, room_id, "alice", "a.txt", b"a")
    client.post(
        f"/api/rooms/{room_id}/stage", json={"file_name": "a.txt"}, headers=_auth("alice")
    )

    client.delete(f"/api/rooms/{room_id}/files/a.txt", headers=_auth("alice"))
    room = client.get(f"/api/rooms/{room_id}", headers=_auth("alice")).json()

    assert room["stage"] is None


def test_non_member_cannot_touch_the_stage(client: TestClient) -> None:
    room_id = _room(client)
    _upload(client, room_id, "alice", "a.txt", b"a")

    resp = client.post(
        f"/api/rooms/{room_id}/stage",
        json={"file_name": "a.txt"},
        headers=_auth("mallory"),
    )

    assert resp.status_code == 404

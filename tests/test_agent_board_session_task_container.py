"""普通对话的任务容器：没有软件工厂项目也能有自己的看板。"""

from __future__ import annotations

from pathlib import Path

from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.host.agent_board.models import AgentBoardTaskStatus
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_agent_board_store, get_engine, get_user_db


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    app = create_app(workspace=workspace, skills_path=skills)
    return TestClient(app)


def _auth(user_id: str = "u1") -> dict[str, str]:
    user_db = get_user_db()
    if user_db.get_by_id(user_id) is None:
        user_db.ensure_casdoor_user(user_id, f"user-{user_id}")
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


def _new_session(session_id: str, *, user_id: str = "u1", solution_id: str = "") -> None:
    get_engine().session_manager.index.create(
        session_id=session_id,
        intent="合同审阅",
        user_id=user_id,
        is_persistent=True,
        solution_id=solution_id or None,
    )


def test_plain_chat_gets_its_own_board_on_first_use(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    _new_session("chat-1")

    first = client.get(
        "/api/agent-board/sessions/chat-1/task-container", headers=_auth()
    )
    assert first.status_code == 200, first.text
    assert first.json()["owner_session_id"] == "chat-1"

    # 第二次要拿到同一个看板，不能每次调用都新建一个。
    second = client.get(
        "/api/agent-board/sessions/chat-1/task-container", headers=_auth()
    )
    assert second.status_code == 200
    assert second.json()["id"] == first.json()["id"]


def test_container_does_not_turn_the_chat_into_a_project_session(
    tmp_path: Path,
) -> None:
    """容器不能让普通对话被当成软件工厂项目会话。

    `get_by_session()` 是全仓库"这个会话属于项目"的判定：工作区解析、端口租约
    scope、全文索引、会话导出、共享查看都按它分支。容器要是走那条路，用户的普通
    对话会静默地搜不到、也改不了工作目录。
    """
    client = _make_client(tmp_path)
    _new_session("chat-2")

    created = client.get(
        "/api/agent-board/sessions/chat-2/task-container", headers=_auth()
    )
    assert created.status_code == 200

    store = get_agent_board_store()
    assert store.get_by_session("chat-2") is None
    assert store.get_by_owner_session("chat-2") is not None


def test_container_stays_out_of_the_project_list(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    _new_session("chat-3")

    client.get("/api/agent-board/sessions/chat-3/task-container", headers=_auth())

    projects = client.get("/api/agent-board/projects", headers=_auth())
    assert projects.status_code == 200
    assert projects.json() == []


def test_project_conversation_keeps_using_the_project_board(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    _new_session("chat-4")
    store = get_agent_board_store()
    project = store.create(
        user_id="u1",
        name="客户拜访管理系统",
        description="",
        workspace_path="/root/customer-visit",
        create_mode="local",
    )
    store.add_session(
        project_id=project.id,
        session_id="chat-4",
        session_type="coding",
        label="main",
        solution_id="app-dev",
        biz_role_id="default",
    )

    response = client.get(
        "/api/agent-board/sessions/chat-4/task-container", headers=_auth()
    )
    assert response.status_code == 200
    assert response.json()["id"] == project.id
    assert store.get_by_owner_session("chat-4") is None


def test_app_dev_chat_without_a_project_still_asks_for_one(tmp_path: Path) -> None:
    """软件工厂的对话必须先有真正的项目，不能用容器绕过保存项目那一步。"""
    client = _make_client(tmp_path)
    _new_session("chat-5", solution_id="app-dev")

    response = client.get(
        "/api/agent-board/sessions/chat-5/task-container", headers=_auth()
    )
    assert response.status_code == 404


def test_container_board_lists_its_tasks(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    _new_session("chat-6")

    container = client.get(
        "/api/agent-board/sessions/chat-6/task-container", headers=_auth()
    ).json()
    store = get_agent_board_store()
    store.create_task(
        container["id"],
        title="核对付款条款",
        description="",
        status=AgentBoardTaskStatus.TODO,
        assignee_type="agent",
        assignee_name="default",
        origin_session_id="chat-6",
    )

    tasks = client.get(
        f"/api/agent-board/projects/{container['id']}/board-tasks", headers=_auth()
    )
    assert tasks.status_code == 200
    assert [t["title"] for t in tasks.json()] == ["核对付款条款"]


def test_container_follows_the_conversation_when_it_changes_directory(
    tmp_path: Path,
) -> None:
    """对话可以自己 cd，容器必须跟着走。

    否则之后派的任务会悄悄跑在换目录之前的那个文件夹里——用户看不到任何报错，
    只会觉得任务"什么都没做"。
    """
    client = _make_client(tmp_path)
    _new_session("chat-7")

    before = client.get(
        "/api/agent-board/sessions/chat-7/task-container", headers=_auth()
    ).json()

    get_engine().session_manager.index.update_workspace_path(
        "chat-7", "/root/合同审阅-二季度"
    )

    after = client.get(
        "/api/agent-board/sessions/chat-7/task-container", headers=_auth()
    )
    assert after.status_code == 200
    assert after.json()["id"] == before["id"]
    assert after.json()["workspace_path"] == "/root/合同审阅-二季度"


def test_deleting_the_conversation_keeps_its_tasks(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    _new_session("chat-8")
    container = client.get(
        "/api/agent-board/sessions/chat-8/task-container", headers=_auth()
    ).json()
    store = get_agent_board_store()
    store.create_task(
        container["id"],
        title="核对付款条款",
        description="",
        status=AgentBoardTaskStatus.TODO,
        assignee_type="agent",
        assignee_name="default",
        origin_session_id="chat-8",
    )

    deleted = client.delete("/api/sessions/chat-8", headers=_auth())
    assert deleted.status_code == 200

    assert store.get_by_owner_session("chat-8") is not None
    assert [t.title for t in store.list_tasks(container["id"])] == ["核对付款条款"]


def test_saving_the_conversation_as_a_project_brings_its_tasks_along(
    tmp_path: Path,
) -> None:
    """存成项目后看板身份会变，任务必须跟着并过去。

    否则用户之前派出去的任务会留在一个再也访问不到的看板上。
    """
    client = _make_client(tmp_path)
    _new_session("chat-9")
    container = client.get(
        "/api/agent-board/sessions/chat-9/task-container", headers=_auth()
    ).json()
    store = get_agent_board_store()
    task = store.create_task(
        container["id"],
        title="核对付款条款",
        description="",
        status=AgentBoardTaskStatus.TODO,
        assignee_type="agent",
        assignee_name="default",
        origin_session_id="chat-9",
    )
    project = store.create(
        user_id="u1",
        name="合同审阅",
        description="",
        workspace_path="/root/合同审阅",
        create_mode="local",
    )

    moved = store.merge_session_container_into(project.id, "chat-9")

    assert moved == 1
    assert store.get_by_owner_session("chat-9") is None
    assert store.get(container["id"]) is None
    assert [t.id for t in store.list_tasks(project.id)] == [task.id]

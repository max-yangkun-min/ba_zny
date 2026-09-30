"""普通对话的任务容器：没有软件工厂项目也能有自己的看板。"""

from __future__ import annotations

from pathlib import Path

import pytest
import sqlalchemy as sa
from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.host.agent_board.models import AgentBoardTaskRunState, AgentBoardTaskStatus
from tests._helpers.app_runtime import offline_maintenance as offline_maintenance
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_agent_board_store, get_engine, get_user_db
from blade_agent.server.routes._agent_board_task_runs import (
    align_container_with_owner,
    stop_container_board_work,
)


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


@pytest.fixture
def local_waiter_schema():
    """Only queued-task settlement opts into the actual R4 SQLite table."""
    def prepare(database):
        with database.begin() as conn:
            conn.execute(sa.text(
                "CREATE TABLE IF NOT EXISTS session_run_waiters ("
                "session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, "
                "run_id TEXT NOT NULL, owner TEXT NOT NULL, "
                "state TEXT NOT NULL DEFAULT 'waiting', PRIMARY KEY(session_id,run_id))"
            ))
    return prepare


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


@pytest.mark.usefixtures("offline_maintenance")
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


def test_container_refuses_tasks_assigned_to_a_person(tmp_path: Path) -> None:
    """对话看板只有主人一个成员，派给人无处可派。

    挡住它也让"删对话时该停什么"只剩一个概念：容器上跑的一定是 task run。
    """
    client = _make_client(tmp_path)
    _new_session("chat-9")
    container = client.get(
        "/api/agent-board/sessions/chat-9/task-container", headers=_auth()
    ).json()

    response = client.post(
        f"/api/agent-board/projects/{container['id']}/board-tasks",
        headers=_auth(),
        json={
            "title": "核对付款条款",
            "assignee_type": "user",
            "assignee_name": "我自己",
            "origin_session_id": "chat-9",
        },
    )

    assert response.status_code == 400
    assert "不能指派给人" in response.json()["detail"]


def test_container_agent_task_runs_as_the_conversation_solution(
    tmp_path: Path,
) -> None:
    """`--agent default` 排出来的 run 要用对话自己的 Solution。

    容器的 default 智能体配置继承了对话的 Solution，但 create_board_task 过去只在
    显式传了 agent_config_id 时才查花名册，于是一个合同审阅对话派出去的任务会变成
    app-dev 智能体。
    """
    client = _make_client(tmp_path)
    _new_session("chat-10", solution_id="general_chat")
    container = client.get(
        "/api/agent-board/sessions/chat-10/task-container", headers=_auth()
    ).json()

    created = client.post(
        f"/api/agent-board/projects/{container['id']}/board-tasks",
        headers=_auth(),
        json={
            "title": "核对付款条款",
            "assignee_type": "agent",
            "assignee_name": "default",
            "origin_session_id": "chat-10",
        },
    )

    assert created.status_code == 200, created.text
    assert created.json()["solution_id"] == "general_chat"


def test_reassigning_to_an_agent_resolves_the_board_agent_roster(
    tmp_path: Path,
) -> None:
    """改派入口不能和创建入口各写一份解析。

    两条路径都得按名字查看板自己的智能体花名册，否则同一张卡片会因为"当初怎么指派
    的"跑成两种不同的智能体。这里用软件工厂项目验证，因为容器上只有智能体任务、
    没有"人任务改派给智能体"这条路。
    """
    client = _make_client(tmp_path)
    store = get_agent_board_store()
    project = store.create(
        user_id="u1",
        name="客户拜访管理系统",
        description="",
        workspace_path="/root/customer-visit",
        create_mode="local",
    )
    store.add_agent_config(
        project.id,
        agent_key="reviewer",
        alias="审阅",
        solution_id="general_chat",
        biz_role_id="reviewer",
    )
    task = store.create_task(
        project.id,
        title="核对付款条款",
        description="",
        status=AgentBoardTaskStatus.TODO,
        assignee_type="user",
        assignee_name="我自己",
    )

    updated = client.patch(
        f"/api/agent-board/projects/{project.id}/board-tasks/{task.id}",
        headers=_auth(),
        json={"assignee_type": "agent", "assignee_name": "reviewer"},
    )

    assert updated.status_code == 200, updated.text
    assert updated.json()["solution_id"] == "general_chat"


@pytest.mark.asyncio
async def test_container_workspace_is_derived_at_dispatch(tmp_path: Path) -> None:
    """派任务时按对话当下的工作目录取，而不是信上一次读留下的值。

    带着记下来的 `--project-id <容器号>` 直接下命令时，CLI 根本不会去调
    `/task-container`，那条唯一会对齐的路径就被绕过去了。
    """
    _make_client(tmp_path)
    _new_session("chat-12")
    engine = get_engine()
    store = get_agent_board_store()
    container = store.get_or_create_session_container(
        "chat-12",
        user_id="u1",
        name="合同审阅",
        workspace_path=engine.session_manager.workspace_display_path("chat-12"),
    )

    engine.session_manager.index.update_workspace_path("chat-12", "/root/合同审阅-二季度")
    aligned = await align_container_with_owner(container)

    assert aligned.id == container.id
    assert aligned.workspace_path == "/root/合同审阅-二季度"


@pytest.mark.asyncio
async def test_teardown_stops_a_task_delegated_by_another_task(
    tmp_path: Path, local_waiter_schema,
) -> None:
    """任务派出去的任务，来源会话是那个子任务会话，不是对话本身。

    停止的门禁按 `origin_session_id` 校验调用者——那是"来源会话要停自己的任务"该有
    的检查，但平台拆台不是替某个来源会话在动手，用它只会必然拒绝、把还在写工作区的
    run 留在原地。
    """
    _make_client(tmp_path)
    _new_session("chat-13")
    local_waiter_schema(get_engine().runner.db)
    store = get_agent_board_store()
    container = store.get_or_create_session_container(
        "chat-13",
        user_id="u1",
        name="合同审阅",
        workspace_path="/root/合同审阅",
    )
    task = store.create_task(
        container.id,
        title="子任务派出来的任务",
        description="",
        status=AgentBoardTaskStatus.TODO,
        assignee_type="agent",
        assignee_name="default",
        origin_session_id="some-child-task-session",
        queue_run=True,
    )

    from blade_agent.server.routes._agent_board_task_runs import _waiter_ticket
    run = store.get_active_task_run(task.id, container.id)
    assert run is not None and run.session_id is None
    assert await _waiter_ticket(run) is None
    stopped, failed = await stop_container_board_work(container.id, "chat-13")

    assert (stopped, failed) == (1, 0)
    assert store.get_task_run(run.id).state == AgentBoardTaskRunState.STOPPED
    assert store.get_task(task.id, container.id).origin_session_id == "some-child-task-session"
    with get_engine().runner.db.connect() as conn:
        assert conn.execute(sa.text("SELECT count(*) FROM session_run_waiters")).scalar_one() == 0


def test_probe_does_not_create_a_board(tmp_path: Path) -> None:
    """界面用的只读探测不能顺手给每个对话建一条容器。

    看板页签只该出现在真的派过任务的对话上，不能因为谁打开了一次右侧面板就建。
    """
    client = _make_client(tmp_path)
    _new_session("chat-14")

    probe = client.get(
        "/api/agent-board/sessions/chat-14/task-container?create=false&probe=true",
        headers=_auth(),
    )

    assert probe.status_code == 200
    assert probe.json() is None
    assert get_agent_board_store().get_by_owner_session("chat-14") is None

    # 智能体真的派了任务之后（CLI 走的是会创建的那条），探测就能看到它。
    store = get_agent_board_store()
    container = store.get_or_create_session_container(
        "chat-14",
        user_id="u1",
        name="合同审阅",
        workspace_path=get_engine().session_manager.workspace_display_path("chat-14"),
    )
    assert (
        client.get(
            "/api/agent-board/sessions/chat-14/task-container?create=false&probe=true",
            headers=_auth(),
        ).json()["id"]
        == container.id
    )


def test_probe_is_read_only_and_does_not_align_the_container(tmp_path: Path) -> None:
    """探测必须是纯读：不解析运行时、不写回容器。

    界面靠轮询这个接口才知道看板第一次出现，而创建路径每次都会解析运行时（沙盒要
    确保用户 home，daemon 要往返一次）并对齐容器的工作区。把它整个跑在轮询上，等于
    让"只是看一眼"持续产生写入和 daemon 往返。工作区的对齐留给真正要派任务的调用，
    所以探测读到旧值是对的。
    """
    client = _make_client(tmp_path)
    _new_session("chat-16")
    store = get_agent_board_store()
    container = store.get_or_create_session_container(
        "chat-16", user_id="u1", name="合同审阅", workspace_path="/root/合同审阅"
    )

    # 对话自己 cd 了。
    get_engine().session_manager.index.update_workspace_path(
        "chat-16", "/root/合同审阅-二季度"
    )

    probe = client.get(
        "/api/agent-board/sessions/chat-16/task-container?create=false&probe=true",
        headers=_auth(),
    )

    assert probe.status_code == 200, probe.text
    assert probe.json()["id"] == container.id
    # 探测没有把工作区对齐过去——对齐是创建路径的责任（见下面的同名用例）。
    assert probe.json()["workspace_path"] == "/root/合同审阅"
    assert store.get(container.id).workspace_path == "/root/合同审阅"


def test_probe_rejects_another_user(tmp_path: Path) -> None:
    """探测不能绕开跨用户隔离：别人的对话不该被探出看板。"""
    client = _make_client(tmp_path)
    _new_session("chat-17")
    get_agent_board_store().get_or_create_session_container(
        "chat-17", user_id="u1", name="合同审阅", workspace_path="/root/合同审阅"
    )

    response = client.get(
        "/api/agent-board/sessions/chat-17/task-container?create=false&probe=true",
        headers=_auth("u2"),
    )

    assert response.status_code == 403


def test_container_refuses_new_members(tmp_path: Path) -> None:
    """容器借的是这个对话自己的工作区，放人进来等于把私人对话暴露出去。

    成员位是跨用户隔离的门禁——文件、Git、任务历史、会话历史、导出、Socket.IO 全
    按它放行，所以不能从这个入口绕过去。
    """
    client = _make_client(tmp_path)
    _new_session("chat-15")
    container = client.get(
        "/api/agent-board/sessions/chat-15/task-container", headers=_auth()
    ).json()

    response = client.post(
        f"/api/agent-board/projects/{container['id']}/members",
        headers=_auth(),
        json={"user_id": "u2"},
    )

    assert response.status_code == 400
    assert "不能添加成员" in response.json()["detail"]
    assert [m.user_id for m in get_agent_board_store().list_members(container["id"])] == ["u1"]

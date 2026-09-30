from concurrent.futures import ThreadPoolExecutor

import pytest
import sqlalchemy as sa

from blade_agent.host.db_models import (
    ChatGroupAssetRow,
    ChatGroupMemberRow,
    ChatGroupRow,
)
from blade_agent.host.sessions.chat_groups import ChatGroupStore, TopicAccessError
from blade_agent.host.sessions.index import SessionIndex
from blade_agent.host.sessions.topic_tasks import TopicTaskStore


def test_members_have_private_counts_and_sessions(tmp_path):
    index, groups = SessionIndex(tmp_path), ChatGroupStore(tmp_path)
    group = groups.create("a", "共享主题", "共享介绍")
    groups.add_members(group.id, "a", ["b"], "viewer")
    index.create("a1", "A 的私有内容", user_id="a", chat_group_id=group.id)
    index.create("a2", "A 的内容", user_id="a", chat_group_id=group.id)
    index.create("b1", "B 的私有内容", user_id="b", chat_group_id=group.id)
    listed = groups.list("b")
    assert [(g.role, g.member_count, g.session_count) for g in listed] == [
        ("viewer", 2, 1)
    ]
    assert groups.get(group.id, "b").instructions == "共享介绍"
    assert [s.id for s in index.list(user_id="b", chat_group_id=group.id)] == ["b1"]
    assert groups.list("stranger") == []
    with pytest.raises(TopicAccessError) as error:
        groups.update(group.id, "b", instructions="blocked")
    assert error.value.status_code == 403


def test_creator_field_never_grants_ownership(tmp_path):
    groups = ChatGroupStore(tmp_path)
    group = groups.create("creator", "主题")
    groups.add_members(group.id, "creator", ["owner"], "viewer")
    with groups._sessionmaker() as session:
        session.execute(
            sa.update(ChatGroupMemberRow)
            .where(
                ChatGroupMemberRow.group_id == group.id,
                ChatGroupMemberRow.user_id == "creator",
            )
            .values(role="viewer")
        )
        session.execute(
            sa.update(ChatGroupMemberRow)
            .where(
                ChatGroupMemberRow.group_id == group.id,
                ChatGroupMemberRow.user_id == "owner",
            )
            .values(role="owner")
        )
        session.commit()
    # Restart must not backfill creator ownership again.
    groups = ChatGroupStore(tmp_path)
    assert groups.require_topic_role(group.id, "owner", "owner") == "owner"
    with pytest.raises(TopicAccessError) as error:
        groups.delete(group.id, "creator")
    assert error.value.status_code == 403
    assert groups.delete(group.id, "owner")


def test_removal_detaches_running_session_without_touching_workspace(tmp_path):
    from blade_agent.host.sessions import SessionStatus

    index, groups = SessionIndex(tmp_path), ChatGroupStore(tmp_path)
    group = groups.create("a", "主题")
    groups.add_members(group.id, "a", ["b"], "editor")
    index.create(
        "b1",
        "私有",
        user_id="b",
        chat_group_id=group.id,
        workspace_path="/root/Groups/private",
    )
    index.update_status("b1", SessionStatus.RUNNING)
    groups.remove_member(group.id, "a", "b")
    session = index.get("b1")
    assert (session.chat_group_id, session.workspace_path, session.status) == (
        None,
        "/root/Groups/private",
        SessionStatus.RUNNING,
    )
    assert groups.get(group.id, "b") is None
    with pytest.raises(ValueError):
        index.create("b2", "blocked", user_id="b", chat_group_id=group.id)


def test_viewer_can_leave_but_cannot_remove_or_demote_owner(tmp_path):
    groups = ChatGroupStore(tmp_path)
    group = groups.create("a", "主题")
    groups.add_members(group.id, "a", ["b"], "viewer")
    with pytest.raises(TopicAccessError) as error:
        groups.remove_member(group.id, "b", "a")
    assert error.value.status_code == 403
    with pytest.raises(TopicAccessError):
        groups.remove_member(group.id, "a", "a")
    with pytest.raises(TopicAccessError):
        groups.update_member(group.id, "a", "a", "viewer")
    groups.remove_member(group.id, "b", "b")
    assert groups.list("b") == []


def test_topic_delete_preserves_other_members_sessions_and_cascades(tmp_path):
    index, groups = SessionIndex(tmp_path), ChatGroupStore(tmp_path)
    tasks = TopicTaskStore(tmp_path)
    group = groups.create("a", "主题")
    groups.add_members(group.id, "a", ["b"], "editor")
    index.create("b1", "私有", user_id="b", chat_group_id=group.id)
    tasks.create(group.id, "b", title="完成工作", owner_user_id="b")
    with groups._sessionmaker() as session:
        session.add(
            ChatGroupAssetRow(
                group_id=group.id,
                path="result.txt",
                size=1,
                sha256="a",
                submitted_by="b",
                message="",
                updated_at="2026-09-30T00:00:00Z",
            )
        )
        session.commit()
    assert groups.delete(group.id, "a")
    assert index.get("b1").chat_group_id is None
    with groups._sessionmaker() as session:
        assert session.execute(sa.select(ChatGroupAssetRow)).scalars().all() == []
        assert session.execute(sa.select(ChatGroupMemberRow)).scalars().all() == []


def test_legacy_owner_backfill_is_once_and_race_safe(tmp_path):
    index = SessionIndex(tmp_path)
    with index._sessionmaker() as session:
        session.add(
            ChatGroupRow(
                id="old",
                user_id="a",
                name="旧主题",
                instructions="",
                created_at="2026-01-01T00:00:00Z",
                updated_at="2026-01-01T00:00:00Z",
            )
        )
        session.commit()
    with ThreadPoolExecutor(max_workers=4) as pool:
        stores = list(pool.map(lambda _: ChatGroupStore(tmp_path), range(4)))
    assert stores[0].list_members("old", "a") == [
        {
            "user_id": "a",
            "role": "owner",
            "added_by": "a",
            "added_at": "2026-01-01T00:00:00Z",
        }
    ]


def test_task_numbers_serialize_independent_stores(tmp_path):
    groups = ChatGroupStore(tmp_path)
    group = groups.create("a", "主题")

    def create(i):
        return TopicTaskStore(tmp_path).create(
            group.id, "a", title=f"Task {i}", owner_user_id="a"
        )

    with ThreadPoolExecutor(max_workers=8) as pool:
        created = list(pool.map(create, range(20)))
    assert sorted(task["number"] for task in created) == list(range(1, 21))


def test_task_owner_departure_and_session_privacy(tmp_path):
    index, groups, tasks = (
        SessionIndex(tmp_path),
        ChatGroupStore(tmp_path),
        TopicTaskStore(tmp_path),
    )
    group = groups.create("a", "主题")
    groups.add_members(group.id, "a", ["b"], "editor")
    groups.add_members(group.id, "a", ["v"], "viewer")
    task = tasks.create(
        group.id, "a", title="任务", owner_user_id="b", start_agent=True
    )
    index.create("private", "任务首条消息", user_id="a", chat_group_id=group.id)
    tasks.set_started_session(group.id, task["id"], "a", "private")
    assert tasks.get(group.id, task["id"], "a")["session_id"] == "private"
    other = tasks.get(group.id, task["id"], "b")
    assert (
        other["session_id"] is None
        and not other["can_open_session"]
        and other["agent_started"]
    )
    with pytest.raises(TopicAccessError) as error:
        tasks.create(group.id, "v", title="blocked", owner_user_id="v")
    assert error.value.status_code == 403
    groups.remove_member(group.id, "a", "b")
    assert tasks.get(group.id, task["id"], "a")["owner_left"]
    with pytest.raises(TopicAccessError) as error:
        tasks.update(group.id, task["id"], "a", status="done")
    assert error.value.status_code == 422
    updated = tasks.update(group.id, task["id"], "a", status="done", owner_user_id="a")
    assert not updated["owner_left"]


@pytest.mark.parametrize("method", ["list", "create", "update", "delete"])
def test_task_nonmembers_always_404(tmp_path, method):
    groups, tasks = ChatGroupStore(tmp_path), TopicTaskStore(tmp_path)
    group = groups.create("a", "主题")
    task = tasks.create(group.id, "a", title="Private", owner_user_id="a")
    with pytest.raises(TopicAccessError) as error:
        if method == "list":
            tasks.list(group.id, "x")
        elif method == "create":
            tasks.create(group.id, "x", title="blocked", owner_user_id="a")
        elif method == "update":
            tasks.update(group.id, task["id"], "x", title="blocked")
        else:
            tasks.delete(group.id, task["id"], "x")
    assert error.value.status_code == 404


@pytest.mark.process
def test_sqlite_migration_and_task_numbers_across_processes(tmp_path):
    import json
    import os
    from pathlib import Path
    import subprocess
    import sys

    index = SessionIndex(tmp_path)
    with index._sessionmaker() as session:
        session.add(
            ChatGroupRow(
                id="old",
                user_id="a",
                name="旧主题",
                instructions="",
                created_at="2026-01-01T00:00:00Z",
                updated_at="2026-01-01T00:00:00Z",
            )
        )
        session.commit()
    repo = Path(__file__).resolve().parents[2]
    env = {
        **os.environ,
        "PYTHONPATH": os.pathsep.join(
            str(repo / part / "src") for part in ("core", "host", "server")
        ),
    }
    script = """
import json, sys
from pathlib import Path
from blade_agent.host.sessions.chat_groups import ChatGroupStore
from blade_agent.host.sessions.topic_tasks import TopicTaskStore
path = Path(sys.argv[1])
ChatGroupStore(path)
tasks = TopicTaskStore(path)
print(json.dumps([tasks.create('old', 'a', title='Task', owner_user_id='a')['number'] for _ in range(4)]))
"""
    workers = [
        subprocess.Popen(
            [sys.executable, "-c", script, str(tmp_path)],
            env=env,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        for _ in range(4)
    ]
    numbers = []
    try:
        for worker in workers:
            output, error = worker.communicate(timeout=20)
            assert worker.returncode == 0, error
            numbers.extend(json.loads(output))
    finally:
        for worker in workers:
            if worker.poll() is None:
                worker.kill()
                worker.wait()
    assert sorted(numbers) == list(range(1, 17))
    assert len(ChatGroupStore(tmp_path).list_members("old", "a")) == 1


def test_postgresql_topic_migration_compiles_without_live_server():
    import importlib.util
    import io
    from pathlib import Path
    from alembic.migration import MigrationContext
    from alembic.operations import Operations

    path = (
        Path(__file__).resolve().parents[2]
        / "server/alembic/versions/b3d6f9a2c514_topic_collaboration.py"
    )
    spec = importlib.util.spec_from_file_location("topic_migration", path)
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    output = io.StringIO()
    context = MigrationContext.configure(
        dialect_name="postgresql", opts={"as_sql": True, "output_buffer": output}
    )
    migration.op = Operations(context)
    migration.upgrade()
    sql = output.getvalue()
    assert sql.count("ON DELETE CASCADE") == 3
    assert "WHERE role = 'owner'" in sql
    assert "ON CONFLICT DO NOTHING" in sql
    assert "UNIQUE (group_id, number)" in sql
    assert "UPDATE chat_groups" not in sql


@pytest.mark.parametrize("store_first", [True, False])
def test_legacy_topic_import_precedes_owner_backfill(tmp_path, store_first):
    import sqlite3

    with sqlite3.connect(tmp_path / ".sessions.db") as connection:
        connection.executescript("""
            CREATE TABLE chat_projects (
                id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL,
                instructions TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            INSERT INTO chat_projects VALUES (
                'legacy-topic', 'original-owner', 'Legacy topic', 'Introduction',
                '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
            );
        """)
    if store_first:
        groups = ChatGroupStore(tmp_path)
        SessionIndex(tmp_path)
    else:
        SessionIndex(tmp_path)
        groups = ChatGroupStore(tmp_path)
    assert (
        groups.require_topic_role("legacy-topic", "original-owner", "owner") == "owner"
    )
    assert groups.get("legacy-topic", "original-owner").instructions == "Introduction"
    # Once migrated, another startup must not recreate a removed creator row.
    groups.add_members("legacy-topic", "original-owner", ["new-owner"], "viewer")
    with groups._sessionmaker() as session:
        session.execute(
            sa.delete(ChatGroupMemberRow).where(
                ChatGroupMemberRow.group_id == "legacy-topic",
                ChatGroupMemberRow.user_id == "original-owner",
            )
        )
        session.execute(
            sa.update(ChatGroupMemberRow)
            .where(
                ChatGroupMemberRow.group_id == "legacy-topic",
                ChatGroupMemberRow.user_id == "new-owner",
            )
            .values(role="owner")
        )
        session.commit()
    restarted = ChatGroupStore(tmp_path)
    SessionIndex(tmp_path)
    assert restarted.get("legacy-topic", "original-owner") is None
    assert restarted.require_topic_role("legacy-topic", "new-owner", "owner") == "owner"

"""Opt-in real PG migration/multi-process coverage; no SQLite substitute."""

import json
import os
from pathlib import Path
import subprocess
import sys

import pytest
import sqlalchemy as sa
from alembic import command
from alembic.config import Config
from sqlalchemy.pool import NullPool

from blade_agent.host.sessions.chat_groups import ChatGroupStore
from blade_agent.host.sessions.index import SessionIndex
from blade_agent.host.sessions.topic_tasks import TopicTaskStore


@pytest.mark.e2e
@pytest.mark.process
@pytest.mark.timeout(90)
def test_postgres_upgrade_multiworker_members_and_task_numbers(tmp_path, monkeypatch):
    url = os.environ.get("TOPIC_TEST_POSTGRES_URL")
    if not url:
        pytest.skip(
            "Set TOPIC_TEST_POSTGRES_URL to an isolated empty PostgreSQL database"
        )
    url = url.replace("postgresql://", "postgresql+psycopg://", 1)
    repo = Path(__file__).resolve().parents[2]
    cfg = Config(str(repo / "server/alembic.ini"))
    cfg.set_main_option("script_location", str(repo / "server/alembic"))
    cfg.set_main_option("sqlalchemy.url", url)
    # Exercise the real deployment migration from the exact pre-feature head.
    command.upgrade(cfg, "a2c5e8f1b403")
    engine = sa.create_engine(url, poolclass=NullPool)
    with engine.begin() as connection:
        connection.execute(
            sa.text(
                "INSERT INTO chat_groups (id,user_id,name,instructions,created_at,updated_at) VALUES ('old','a','Legacy','Introduction','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z')"
            )
        )
    monkeypatch.setenv("BLADE_AGENT_DATABASE_URL", url)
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
groups = ChatGroupStore(path)
assert groups.require_topic_role('old', 'a', 'owner') == 'owner'
tasks = TopicTaskStore(path)
print(json.dumps([tasks.create('old', 'a', title='Task', owner_user_id='a')['number'] for _ in range(5)]))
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
            output, error = worker.communicate(timeout=45)
            assert worker.returncode == 0, error
            numbers.extend(json.loads(output))
    finally:
        for worker in workers:
            if worker.poll() is None:
                worker.kill()
                worker.wait()
    assert sorted(numbers) == list(range(1, 21))
    groups, tasks, index = (
        ChatGroupStore(tmp_path),
        TopicTaskStore(tmp_path),
        SessionIndex(tmp_path),
    )
    assert len(groups.list_members("old", "a")) == 1
    assert len(tasks.list("old", "a")) == 20
    with engine.connect() as connection:
        assert (
            connection.execute(
                sa.text("SELECT version_num FROM alembic_version")
            ).scalar_one()
            == "b3d6f9a2c514"
        )
        assert (
            connection.execute(
                sa.text(
                    "SELECT added_at FROM chat_group_member WHERE group_id='old' AND user_id='a'"
                )
            ).scalar_one()
            == "2026-01-01T00:00:00Z"
        )
    groups.add_members("old", "a", ["b"], "viewer")
    index.create("b-session", "Private B", user_id="b", chat_group_id="old")
    assert groups.list("a")[0].session_count == 0
    assert groups.list("b")[0].session_count == 1
    groups.remove_member("old", "a", "b")
    assert index.get("b-session").chat_group_id is None
    assert groups.get("old", "b") is None
    assert groups.delete("old", "a")
    with engine.connect() as connection:
        assert (
            connection.execute(
                sa.text("SELECT COUNT(*) FROM chat_group_task")
            ).scalar_one()
            == 0
        )
        assert (
            connection.execute(
                sa.text("SELECT COUNT(*) FROM chat_group_member")
            ).scalar_one()
            == 0
        )
    engine.dispose()


@pytest.mark.e2e
@pytest.mark.process
@pytest.mark.parametrize("deferred", [False, True], ids=["delete-statement", "commit"])
def test_postgres_topic_delete_failure_rolls_back_collaborator_binding(
    tmp_path, monkeypatch, deferred
):
    from blade_agent.host.db_models import ChatGroupAssetRow

    url = os.environ.get("TOPIC_TEST_POSTGRES_URL")
    if not url:
        pytest.skip("Set TOPIC_TEST_POSTGRES_URL to an isolated PostgreSQL database")
    monkeypatch.setenv("BLADE_AGENT_DATABASE_URL", url)
    groups, index = ChatGroupStore(tmp_path), SessionIndex(tmp_path)
    group = groups.create("owner", "Delete failure")
    groups.add_members(group.id, "owner", ["viewer"], "viewer")
    sid = f"private-{deferred}"
    index.create(sid, "Private", user_id="viewer", chat_group_id=group.id)
    constraint = "DEFERRABLE INITIALLY DEFERRED" if deferred else ""
    with groups._sessionmaker.begin() as session:
        session.add(
            ChatGroupAssetRow(
                group_id=group.id,
                path="report.txt",
                size=6,
                sha256="hash",
                submitted_by="viewer",
                message="",
                updated_at="2026-09-30T00:00:00Z",
            )
        )
        session.execute(
            sa.text(
                "CREATE TABLE topic_delete_guard (group_id TEXT REFERENCES chat_groups(id) "
                + constraint
                + ")"
            )
        )
        session.execute(
            sa.text("INSERT INTO topic_delete_guard (group_id) VALUES (:id)"),
            {"id": group.id},
        )
    try:
        with pytest.raises(sa.exc.IntegrityError):
            groups.delete(group.id, "owner")
        assert groups.get(group.id, "viewer") is not None
        assert index.get(sid).chat_group_id == group.id
        with groups._sessionmaker() as session:
            assert session.get(ChatGroupAssetRow, (group.id, "report.txt")) is not None
    finally:
        with groups._sessionmaker.begin() as session:
            session.execute(sa.text("DROP TABLE topic_delete_guard"))
    assert groups.delete(group.id, "owner")
    assert index.get(sid).chat_group_id is None

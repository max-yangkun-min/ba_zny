from __future__ import annotations

import sqlite3
from pathlib import Path

from blade_agent.host.agent_board import AgentBoardStore


def test_agent_board_schema_does_not_rename_legacy_tables(tmp_path: Path) -> None:
    """旧表 software_factory_v2_* 保持不动，新表 agent_board_* 独立创建。"""
    db_path = tmp_path / "sessions.db"
    legacy_prefix = "software_" + "factory_v2"
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            f"""
            CREATE TABLE {legacy_prefix}_project (
                id            INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id       TEXT NOT NULL,
                name          TEXT NOT NULL,
                description   TEXT NOT NULL DEFAULT '',
                dir_path      TEXT NOT NULL DEFAULT '',
                create_mode   TEXT NOT NULL DEFAULT 'blank',
                source_repo   TEXT NOT NULL DEFAULT '',
                status        TEXT NOT NULL DEFAULT 'pending',
                created_at    TEXT NOT NULL,
                updated_at    TEXT NOT NULL
            )
            """
        )
        conn.execute(
            f"""
            INSERT INTO {legacy_prefix}_project
                (user_id, name, description, dir_path, create_mode, source_repo, status, created_at, updated_at)
            VALUES ('u1', 'Legacy board', '', '', 'blank', '', 'pending', '2026-01-01', '2026-01-01')
            """
        )
        conn.commit()
    finally:
        conn.close()

    AgentBoardStore(db_path)

    conn = sqlite3.connect(db_path)
    try:
        table_names = {
            row[0]
            for row in conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
            ).fetchall()
        }
    finally:
        conn.close()
    assert "agent_board_project" in table_names
    assert f"{legacy_prefix}_project" in table_names


def test_legacy_gitea_project_is_marked_for_migration(tmp_path: Path) -> None:
    db_path = tmp_path / "legacy-gitea.db"
    conn = sqlite3.connect(db_path)
    try:
        conn.execute(
            """
            CREATE TABLE agent_board_project (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id TEXT NOT NULL,
                name TEXT NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                dir_path TEXT NOT NULL DEFAULT '',
                create_mode TEXT NOT NULL DEFAULT 'gitea',
                gitea_repo TEXT NOT NULL DEFAULT '',
                gitea_host TEXT NOT NULL DEFAULT '',
                gitea_pat TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'pending',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            INSERT INTO agent_board_project
                (user_id, name, dir_path, gitea_repo, gitea_host, gitea_pat,
                 created_at, updated_at)
            VALUES
                ('u1', '老项目', '/root/projects/old', 'team/old.git',
                 'http://gitea:3000', 'secret', '2026-01-01', '2026-01-01')
            """
        )
        conn.execute(
            """
            INSERT INTO agent_board_project
                (user_id, name, dir_path, gitea_repo, gitea_host,
                 created_at, updated_at)
            VALUES
                ('u1', '完整地址项目', '/root/projects/full-url',
                 'https://alice:secret@gitea.example/team/full.git', 'http://wrong-host',
                '2026-01-02', '2026-01-02')
            """
        )
        conn.execute(
            """
            INSERT INTO agent_board_project
                (user_id, name, dir_path, gitea_repo, gitea_host,
                 created_at, updated_at)
            VALUES
                ('u1', '空用户名令牌项目', '/root/projects/password-only',
                 'https://:token@gitea.example/team/token.git', '',
                '2026-01-03', '2026-01-03')
            """
        )
        conn.execute(
            """
            INSERT INTO agent_board_project
                (user_id, name, dir_path, gitea_repo, gitea_host,
                 created_at, updated_at)
            VALUES
                ('u1', 'SSH 凭证项目', '/root/projects/ssh-credential',
                 'ssh://alice:secret@gitea.example/team/ssh.git', '',
                 '2026-01-04', '2026-01-04')
            """
        )
        conn.commit()
    finally:
        conn.close()

    store = AgentBoardStore(db_path)
    project = store.get_for_user(1, "u1")

    assert project is not None
    assert project.code_source == "gitea"
    assert project.source_repo_url == "http://gitea:3000/team/old.git"
    assert store.get_legacy_gitea_details(1, "u1")["gitea_pat"] == "secret"
    absolute_project = store.get_for_user(2, "u1")
    assert absolute_project is not None
    assert absolute_project.source_repo_url == "https://gitea.example/team/full.git"
    password_only_project = store.get_for_user(3, "u1")
    assert password_only_project is not None
    assert (
        password_only_project.source_repo_url
        == "https://gitea.example/team/token.git"
    )
    ssh_project = store.get_for_user(4, "u1")
    assert ssh_project is not None
    assert ssh_project.source_repo_url == "ssh://gitea.example/team/ssh.git"

    store.set_code_source_for_user(
        1,
        "u1",
        "local_git",
        source_repo_url=project.source_repo_url,
        expected_source="gitea",
    )
    # Re-opening the upgraded DB must not mark a completed migration as Gitea again.
    reopened = AgentBoardStore(db_path).get_for_user(1, "u1")
    assert reopened is not None
    assert reopened.code_source == "local_git"

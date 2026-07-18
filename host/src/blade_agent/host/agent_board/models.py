"""Data models for agent board."""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum


class AgentBoardTaskStatus(StrEnum):
    TODO = "todo"
    RUNNING = "running"
    REVIEW = "review"
    DONE = "done"
    ARCHIVE = "archive"

    @classmethod
    def from_db(cls, value: str) -> AgentBoardTaskStatus:
        _LEGACY = {
            "completed": cls.DONE,
            "unassigned": cls.TODO,
            "not_started": cls.TODO,
            "in_progress": cls.RUNNING,
            "in_review": cls.REVIEW,
            "archived": cls.ARCHIVE,
        }
        return _LEGACY.get(value) or cls(value)


@dataclass
class AgentBoardProject:
    id: int
    user_id: str
    name: str
    description: str
    dir_path: str
    create_mode: str  # "blank" | "local"
    status: str  # "running" | "pending" | "stopped"
    created_at: str
    updated_at: str
    code_source: str = "local_git"  # "gitea" | "local_git"
    source_repo_url: str = ""  # 迁移记录；切换后仍保留原 Gitea URL
    is_favorite: bool = False


@dataclass
class AgentBoardSession:
    id: int
    project_id: int
    session_id: str
    session_type: str  # e.g. "requirements" | "ui_design" | "coding"
    label: str
    solution_id: str
    biz_role_id: str
    created_at: str


@dataclass
class AgentBoardAgentConfig:
    id: int
    project_id: int
    agent_key: str
    alias: str
    solution_id: str
    biz_role_id: str
    sort_order: int
    created_at: str
    updated_at: str


@dataclass
class AgentBoardTaskEvent:
    id: int
    project_id: int
    task_id: int
    session_id: str
    source_id: str
    kind: str
    description: str
    err_msg: str
    actor: str
    payload_json: str
    created_at: str


@dataclass
class AgentBoardTask:
    id: int
    project_id: int
    title: str
    description: str
    status: AgentBoardTaskStatus
    assignee_type: str
    assignee_name: str
    agent_config_id: int | None
    session_id: str | None
    solution_id: str | None
    biz_role_id: str | None
    origin_session_id: str | None
    created_at: str
    updated_at: str

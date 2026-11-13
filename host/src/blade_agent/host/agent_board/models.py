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


class AgentBoardTaskRunState(StrEnum):
    QUEUED = "queued"
    STARTING = "starting"
    RUNNING = "running"
    STOPPING = "stopping"
    SUCCEEDED = "succeeded"
    FAILED = "failed"
    STOPPED = "stopped"

    @property
    def is_terminal(self) -> bool:
        return self in {
            self.SUCCEEDED,
            self.FAILED,
            self.STOPPED,
        }


NONTERMINAL_TASK_RUN_STATES: tuple[AgentBoardTaskRunState, ...] = tuple(
    state for state in AgentBoardTaskRunState if not state.is_terminal
)

TERMINAL_TASK_RUN_STATES: tuple[AgentBoardTaskRunState, ...] = tuple(
    state for state in AgentBoardTaskRunState if state.is_terminal
)


class AgentBoardRunCleanupState(StrEnum):
    """How far a settled run's teardown has got.

    Cleanup is destructive — it stops the session's background work and deletes
    the worktree — so "should it run" is not a boolean. These are the four
    situations that actually occur:

    ``PENDING``  settled, teardown not started or interrupted; retry it.
    ``RUNNING``  a process owns it right now (``cleanup_lease_until``).
    ``BLOCKED``  it must not run: the session has moved on to a newer turn, and
                 the teardown would destroy that work. Needs a person, not a
                 retry.
    ``DONE``     finished; ``cleaned_at`` records when.

    A single timestamp could only say done-or-not, so a run that died halfway,
    a run that must never be retried, and a run that had simply not started all
    looked identical and the scan had to either retry everything or nothing.
    """

    PENDING = "pending"
    RUNNING = "running"
    BLOCKED = "blocked"
    DONE = "done"


@dataclass
class AgentBoardProject:
    id: int
    user_id: str
    name: str
    description: str
    workspace_path: str
    create_mode: str  # "blank" | "local"
    status: str  # "running" | "pending" | "stopped"
    created_at: str
    updated_at: str
    is_favorite: bool = False
    # 非空表示这是某个对话的任务容器，不是软件工厂项目。见 db_models 上的说明。
    owner_session_id: str | None = None

@dataclass
class AgentBoardProjectMember:
    id: int
    project_id: int
    user_id: str
    role: str  # "owner" | "member"
    is_favorite: bool
    added_by: str | None
    added_at: str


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
    # 看板任务会话专有：建链接时快照下来的任务号和发起它的那次对话
    board_task_id: int | None = None
    board_task_origin_session_id: str | None = None


@dataclass(frozen=True)
class AppDevPortLease:
    id: int
    host_id: str
    scope_kind: str
    scope_id: str
    runtime_user_id: str
    host_port: int
    preview_path: str | None
    acquired_at: str
    created_at: str
    updated_at: str
    last_active_at: str | None = None
    last_command: str | None = None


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
    run_id: int | None = None


@dataclass
class AgentBoardTaskRun:
    id: int
    project_id: int
    task_id: int
    generation: int
    state: AgentBoardTaskRunState
    instruction: str
    session_id: str | None
    solution_id: str
    biz_role_id: str
    origin_session_id: str | None
    execution_json: str
    error: str
    created_at: str
    updated_at: str
    # When this run's teardown finished. NULL on a terminal run means settlement
    # happened but its cleanup has not; that is the fact the old waiter row used
    # to carry, and it has to live in the business row instead.
    cleaned_at: str | None = None
    # The run the board started in the session. The cleanup fence compares it
    # with what the history shows last, so a teardown never destroys the work of
    # a newer turn.
    runner_run_id: str | None = None
    cleanup_state: AgentBoardRunCleanupState = AgentBoardRunCleanupState.PENDING
    cleanup_lease_until: str | None = None
    cleanup_attempts: int = 0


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
    execution_json: str = "{}"
    active_run_id: int | None = None
    assignee_user_id: str | None = None

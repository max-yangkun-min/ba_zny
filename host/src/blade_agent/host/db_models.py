"""host 侧数据的 ORM 模型唯一 schema 来源。

覆盖范围见 docs/specs/260710-host-pg-migration/00-总体计划.md §3。与 server 侧
14 张平台表（``blade_agent.server.db_models``）共用本模块声明的 ``Base``/metadata、
同一条 Alembic 版本链。

只用可移植列类型:Text/Integer/Boolean/Float。时间戳一律 Text，由应用层写入
ISO 字符串。
"""

from __future__ import annotations

import sqlalchemy as sa
from sqlalchemy.orm import DeclarativeBase


class Base(DeclarativeBase):
    pass


class SessionRow(Base):
    __tablename__ = "sessions"
    __table_args__ = (
        sa.Index("idx_sessions_chat_group", "chat_group_id"),
        sa.Index("idx_sessions_user_updated", "user_id", "updated_at"),
        sa.Index("idx_sessions_status_updated", "status", "updated_at"),
        sa.CheckConstraint(
            "parent_session_id IS NULL OR (subagent_name IS NOT NULL AND length(trim(subagent_name)) > 0)",
            name="ck_sessions_subagent_name",
        ),
        sa.CheckConstraint(
            "NOT subagent_readonly OR (parent_session_id IS NOT NULL AND "
            "subagent_create_request_id IS NOT NULL AND length(trim(subagent_create_request_id)) > 0)",
            name="ck_sessions_subagent_create_req",
        ),
        sa.Index(
            "uq_sessions_parent_subagent_name", "parent_session_id", "subagent_name", unique=True,
            sqlite_where=sa.text("parent_session_id IS NOT NULL"),
            postgresql_where=sa.text("parent_session_id IS NOT NULL"),
        ),
        sa.Index(
            "uq_sessions_parent_create_req", "parent_session_id", "subagent_create_request_id",
            unique=True,
            sqlite_where=sa.text("parent_session_id IS NOT NULL AND subagent_create_request_id IS NOT NULL"),
            postgresql_where=sa.text("parent_session_id IS NOT NULL AND subagent_create_request_id IS NOT NULL"),
        ),
    )

    id = sa.Column(sa.Text, primary_key=True)
    parent_session_id = sa.Column(sa.Text, nullable=True)
    subagent_name = sa.Column(sa.Text, nullable=True)
    subagent_create_request_id = sa.Column(sa.Text, nullable=True)
    subagent_isolation = sa.Column(sa.Text, nullable=True)
    subagent_readonly = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    # Which runtime this session runs in: "sandbox" (a container) or "lite"
    # (files only, no command execution). The server default is "sandbox"
    # because every existing row was created by that runtime.
    runtime_kind = sa.Column(sa.Text, nullable=False, server_default="sandbox")
    intent = sa.Column(sa.Text, nullable=False)
    status = sa.Column(sa.Text, nullable=False, server_default="created")
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)
    plan_summary = sa.Column(sa.Text, nullable=True)
    user_id = sa.Column(sa.Text, nullable=True)
    solution_id = sa.Column(sa.Text, nullable=True)
    solution_identity_json = sa.Column(sa.Text, nullable=True)
    biz_role_id = sa.Column(sa.Text, nullable=True)
    last_sequence = sa.Column(sa.Integer, nullable=False, server_default=sa.text("0"))
    model = sa.Column(sa.Text, nullable=True)
    shared = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    replay_state = sa.Column(sa.Text, nullable=True)
    is_pinned = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    pinned_at = sa.Column(sa.Text, nullable=True)
    is_example = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    memory_enabled = sa.Column(sa.Boolean, nullable=False, server_default=sa.true())
    is_persistent = sa.Column(sa.Boolean, nullable=True, server_default=sa.false())
    initiator = sa.Column(sa.Text, nullable=True)
    is_headless = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    session_env = sa.Column(sa.Text, nullable=True)
    plugin_selection = sa.Column(sa.Text, nullable=True)
    compaction_ratio = sa.Column(sa.Float, nullable=True)
    compaction_preference = sa.Column(sa.Text, nullable=False, server_default="default")
    workspace_id = sa.Column(sa.Text, nullable=True)
    workspace_path = sa.Column(sa.Text, nullable=True)
    disable_tools_json = sa.Column(sa.Text, nullable=False, server_default="[]")
    feedback_eligible_entry_id = sa.Column(sa.Text, nullable=True)
    ba_version = sa.Column(sa.Text, nullable=True)
    sandbox_version = sa.Column(sa.Text, nullable=True)
    chat_group_id = sa.Column(
        sa.Text,
        nullable=True,
    )


class ScheduledSessionRow(Base):
    """Task-owned execution context; separate from customer extra_info."""

    __tablename__ = "scheduled_task_sessions"
    session_id = sa.Column(sa.Text, sa.ForeignKey("sessions.id", ondelete="CASCADE"), primary_key=True)
    task_id = sa.Column(sa.Text, nullable=False)
    context_json = sa.Column(sa.Text, nullable=False)


class AnonymousSessionRow(Base):
    """Explicit link-access registration; creator credentials stay server-side."""

    __tablename__ = "anonymous_sessions"
    session_id = sa.Column(sa.Text, sa.ForeignKey("sessions.id", ondelete="CASCADE"), primary_key=True)
    created_by = sa.Column(sa.Text, nullable=False, index=True)


class ChatGroupRow(Base):
    """Shared topics; user_id records the creator, never authorization."""

    __tablename__ = "chat_groups"
    __table_args__ = (sa.Index("idx_chat_groups_user_updated", "user_id", "updated_at"),)

    id = sa.Column(sa.Text, primary_key=True)
    user_id = sa.Column(sa.Text, nullable=False)
    initiator = sa.Column(sa.Text, nullable=True)
    name = sa.Column(sa.Text, nullable=False)
    instructions = sa.Column(sa.Text, nullable=False, server_default="")
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class ChatGroupMemberRow(Base):
    __tablename__ = "chat_group_member"
    __table_args__ = (
        sa.CheckConstraint("role IN ('owner', 'editor', 'viewer')", name="ck_topic_member_role"),
        sa.Index("idx_topic_member_user", "user_id", "group_id"),
        sa.Index("idx_topic_single_owner", "group_id", unique=True,
                 sqlite_where=sa.text("role = 'owner'"), postgresql_where=sa.text("role = 'owner'")),
    )

    group_id = sa.Column(sa.Text, sa.ForeignKey("chat_groups.id", ondelete="CASCADE"), primary_key=True)
    user_id = sa.Column(sa.Text, primary_key=True)
    role = sa.Column(sa.Text, nullable=False)
    added_by = sa.Column(sa.Text, nullable=False)
    added_at = sa.Column(sa.Text, nullable=False)


class ChatGroupTaskRow(Base):
    __tablename__ = "chat_group_task"
    __table_args__ = (
        sa.UniqueConstraint("group_id", "number", name="uq_topic_task_number"),
        sa.CheckConstraint("status IN ('todo', 'doing', 'done')", name="ck_topic_task_status"),
    )

    id = sa.Column(sa.Text, primary_key=True)
    group_id = sa.Column(sa.Text, sa.ForeignKey("chat_groups.id", ondelete="CASCADE"), nullable=False)
    number = sa.Column(sa.Integer, nullable=False)
    title = sa.Column(sa.Text, nullable=False)
    description = sa.Column(sa.Text, nullable=False, server_default="")
    owner_user_id = sa.Column(sa.Text, nullable=False)
    due_date = sa.Column(sa.Text, nullable=True)
    status = sa.Column(sa.Text, nullable=False, server_default="todo")
    session_id = sa.Column(sa.Text, nullable=True)
    created_by = sa.Column(sa.Text, nullable=False)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class ChatGroupAssetRow(Base):
    """Platform-owned files. Go topic assets uses this same portable schema."""
    __tablename__ = "chat_group_asset"

    group_id = sa.Column(sa.Text, sa.ForeignKey("chat_groups.id", ondelete="CASCADE"), primary_key=True)
    path = sa.Column(sa.Text, primary_key=True)
    size = sa.Column(sa.Integer, nullable=False)
    sha256 = sa.Column(sa.Text, nullable=False)
    submitted_by = sa.Column(sa.Text, nullable=False)
    session_id = sa.Column(sa.Text, nullable=True)
    message = sa.Column(sa.Text, nullable=False, server_default="")
    updated_at = sa.Column(sa.Text, nullable=False)


# Gateway-owned tables are registered here because fresh SQLite databases
# create the current metadata before stamping the Alembic head.
sa.Table(
    "session_history_projection",
    Base.metadata,
    sa.Column("session_id", sa.Text, sa.ForeignKey("sessions.id", ondelete="CASCADE"), primary_key=True),
    sa.Column("parse_version", sa.Integer, nullable=False),
    sa.Column("file_identity", sa.Text, nullable=False),
    sa.Column("file_size", sa.BigInteger, nullable=False),
    sa.Column("file_mtime_ns", sa.BigInteger, nullable=False),
    sa.Column("file_ctime_ns", sa.BigInteger, nullable=False),
    sa.Column("valid_prefix_offset", sa.BigInteger, nullable=False),
    sa.Column("valid_prefix_line", sa.BigInteger, nullable=False),
    sa.Column("prefix_head_sha256", sa.Text, nullable=False),
    sa.Column("prefix_tail_sha256", sa.Text, nullable=False),
    sa.Column("last_log_seq", sa.Text, nullable=False),
    sa.Column("epoch", sa.Text, nullable=False),
    sa.Column("import_boundary_log_seq", sa.Text, nullable=False),
    sa.Column("active_branch_tip", sa.Text, nullable=False, server_default=""),
    sa.Column("active_plan_entry_id", sa.Text, nullable=False, server_default=""),
    sa.Column("active_plan_offset", sa.BigInteger, nullable=False, server_default=sa.text("-1")),
    sa.Column("active_plan_line", sa.BigInteger, nullable=False, server_default=sa.text("0")),
    sa.Column("active_plan_len", sa.Integer, nullable=False, server_default=sa.text("0")),
    sa.Column("active_plan_json", sa.Text),
    sa.Column("message_error", sa.Text, nullable=False, server_default=""),
    sa.Column("message_tip", sa.Text, nullable=False, server_default=""),
    sa.Column("partial_tail", sa.Integer, nullable=False, server_default=sa.text("0")),
    sa.Column("strict_error", sa.Text, nullable=False, server_default=""),
    sa.Column("updated_at", sa.Text, nullable=False),
    sa.Column("state_revision", sa.BigInteger, nullable=False, server_default=sa.text("1")),
)

sa.Table(
    "session_request_evidence",
    Base.metadata,
    sa.Column(
        "session_id", sa.Text,
        sa.ForeignKey("session_history_projection.session_id", ondelete="CASCADE"),
        primary_key=True,
    ),
    sa.Column("client_request_id", sa.Text, primary_key=True),
    sa.Column("evidence_json", sa.Text, nullable=False),
)

sa.Table(
    "session_history_query_refs",
    Base.metadata,
    sa.Column(
        "session_id", sa.Text,
        sa.ForeignKey("session_history_projection.session_id", ondelete="CASCADE"),
        primary_key=True,
    ),
    sa.Column("ref_kind", sa.Text, primary_key=True),
    sa.Column("ref_key", sa.Text, primary_key=True),
    sa.Column("line_seq", sa.BigInteger, primary_key=True),
    sa.Column("byte_offset", sa.BigInteger, nullable=False),
    sa.Column("byte_len", sa.Integer, nullable=False),
    sa.Column("is_recovery", sa.Integer, nullable=False, server_default=sa.text("0")),
    sa.Column("response_group", sa.Integer, nullable=False),
    sa.Column("response_order", sa.BigInteger, nullable=False),
    sa.Column("run_id", sa.Text, nullable=False),
    sa.Column("input_run_id", sa.Text, nullable=False),
    sa.Column("is_answer", sa.Integer, nullable=False),
    sa.Column("links_answers", sa.Integer, nullable=False),
)


class SessionSearchDocumentRow(Base):
    """Derived, rebuildable conversation search projection."""

    __tablename__ = "session_search_documents"
    __table_args__ = (sa.Index("ix_session_search_documents_user", "user_id"),)

    session_id = sa.Column(
        sa.Text,
        sa.ForeignKey("sessions.id", ondelete="CASCADE"),
        primary_key=True,
    )
    user_id = sa.Column(sa.Text, nullable=False)
    body = sa.Column(sa.Text, nullable=False)
    history_signature = sa.Column(sa.Text, nullable=False, server_default="")
    indexed_at = sa.Column(sa.Text, nullable=False)


class SessionSearchFileIndexRow(Base):
    """Presence marker for a rebuilt file projection, including an empty directory."""

    __tablename__ = "session_search_file_indexes"

    session_id = sa.Column(
        sa.Text,
        sa.ForeignKey("sessions.id", ondelete="CASCADE"),
        primary_key=True,
    )
    user_id = sa.Column(sa.Text, nullable=False)
    indexed_at = sa.Column(sa.Text, nullable=False)


class SessionSearchFileRow(Base):
    """Derived, rebuildable workspace file-name search projection."""

    __tablename__ = "session_search_files"
    __table_args__ = (
        sa.PrimaryKeyConstraint("session_id", "path"),
        sa.Index("ix_session_search_files_user", "user_id"),
    )

    session_id = sa.Column(
        sa.Text,
        sa.ForeignKey("sessions.id", ondelete="CASCADE"),
        nullable=False,
    )
    path = sa.Column(sa.Text, nullable=False)
    user_id = sa.Column(sa.Text, nullable=False)
    name = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class SessionIndexMigrationRow(Base):
    """Durable marker for one-time, data-preserving session migrations."""

    __tablename__ = "session_index_migrations"

    name = sa.Column(sa.Text, primary_key=True)
    version = sa.Column(sa.Integer, nullable=False)
    applied_at = sa.Column(sa.Text, nullable=False)


class SessionShare(Base):
    __tablename__ = "session_shares"
    __table_args__ = (sa.Index("idx_session_shares_session", "session_id"),)

    token = sa.Column(sa.Text, primary_key=True)
    session_id = sa.Column(sa.Text, nullable=False)
    created_by = sa.Column(sa.Text, nullable=True)
    created_at = sa.Column(sa.Text, nullable=False)
    expires_at = sa.Column(sa.Text, nullable=True)
    revoked = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())


class ResultFeedbackRow(Base):
    __tablename__ = "result_feedback"
    __table_args__ = (
        sa.UniqueConstraint(
            "user_id",
            "session_id",
            "assistant_entry_id",
            name="uq_result_feedback_user_session_entry",
        ),
        sa.Index("idx_result_feedback_session_user", "session_id", "user_id"),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    user_id = sa.Column(sa.Text, nullable=False)
    session_id = sa.Column(
        sa.Text,
        sa.ForeignKey("sessions.id", ondelete="CASCADE"),
        nullable=False,
    )
    assistant_entry_id = sa.Column(sa.Text, nullable=False)
    surface = sa.Column(sa.Text, nullable=False)
    project_id = sa.Column(sa.Text, nullable=True)
    helpful = sa.Column(sa.Boolean, nullable=False)
    reason = sa.Column(sa.Text, nullable=True)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class SessionExtraInfo(Base):
    __tablename__ = "session_extra_info"

    session_id = sa.Column(sa.Text, primary_key=True)
    extra_json = sa.Column(sa.Text, nullable=False)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class SessionExtraTaskIndex(Base):
    __tablename__ = "session_extra_task_index"
    __table_args__ = (
        sa.Index("idx_session_extra_task_task", "task_id"),
        sa.Index("idx_session_extra_task_session", "session_id"),
    )

    task_id = sa.Column(sa.Text, primary_key=True)
    session_id = sa.Column(sa.Text, primary_key=True)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class SessionServiceRoute(Base):
    __tablename__ = "session_service_routes"
    __table_args__ = (sa.Index("idx_session_service_routes_service", "service_url"),)

    session_id = sa.Column(sa.Text, primary_key=True)
    service_url = sa.Column(sa.Text, nullable=False)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class RoomSubscription(Base):
    """哪个 worker 上有人在订阅某个协同空间。

    房间事件用 Socket.IO 的进程内 room 广播，所以 nginx 把同一个房间的不同人
    分到不同 worker 时，对方收不到。这张表记录「哪个 worker 上有这个房间的
    订阅者」，让广播方把事件转给其余 worker（见
    ``docs/specs/260913-cross-worker-room-fanout/design.md``）。

    和 ``SessionServiceRoute`` 同一类东西——都是跨实例路由信息，都放共享库。
    区别在于那张表按 ``session_id`` 记会话归属（智能体成员有会话），这张表按
    ``user_id`` 记人（人类成员没有会话）。
    """

    __tablename__ = "room_subscriptions"
    __table_args__ = (
        sa.Index("idx_room_subscriptions_room", "room_id"),
        sa.Index("idx_room_subscriptions_heartbeat", "heartbeat_at"),
    )

    room_id = sa.Column(sa.Text, primary_key=True)
    user_id = sa.Column(sa.Text, primary_key=True)
    service_url = sa.Column(sa.Text, primary_key=True)
    heartbeat_at = sa.Column(sa.Text, nullable=False)
    """最后一次心跳时间。超过 TTL 视为该 worker 已不在线。"""
    created_at = sa.Column(sa.Text, nullable=False)


class MemoryRow(Base):
    __tablename__ = "memories"
    __table_args__ = (
        sa.Index("ix_memories_recall_role", "record_type", "scope", "owner", "created_at", "id"),
        sa.Index("ix_memories_recall_user", "record_type", "scope", "owner", "user_id", "created_at", "id"),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    type = sa.Column(sa.Text, nullable=False)
    content = sa.Column(sa.Text, nullable=False)
    source_session = sa.Column(sa.Text, nullable=False)
    user_id = sa.Column(sa.Text, nullable=True)
    skill_name = sa.Column(sa.Text, nullable=True)
    created_at = sa.Column(sa.Text, nullable=False)
    hit_count = sa.Column(sa.Integer, nullable=True, server_default=sa.text("0"))
    last_hit_at = sa.Column(sa.Text, nullable=True)
    updated_at = sa.Column(sa.Text, nullable=True)
    disabled = sa.Column(sa.Boolean, nullable=True, server_default=sa.false())
    record_type = sa.Column(sa.Text, nullable=True, server_default="memory")
    scope = sa.Column(sa.Text, nullable=True)
    owner = sa.Column(sa.Text, nullable=True)
    topic = sa.Column(sa.Text, nullable=True)
    mem0_id = sa.Column(sa.Text, nullable=True)
    superseded_by = sa.Column(sa.Integer, nullable=True)
    write_reason = sa.Column(sa.Text, nullable=True)


class MemoryUserOverride(Base):
    """单个用户对一条共享记忆（biz_role/skill_comment）的个人化启停覆盖。

    只影响 override 所属的 user_id 本人的召回与记忆页展示，不改写 MemoryRow
    本身——共享记忆对其他用户保持原样可见/可召回。
    """

    __tablename__ = "memory_user_overrides"
    __table_args__ = (
        sa.UniqueConstraint(
            "memory_id", "user_id", name="idx_memory_user_overrides_uniq"
        ),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    memory_id = sa.Column(
        sa.Integer, sa.ForeignKey("memories.id", ondelete="CASCADE"), nullable=False
    )
    user_id = sa.Column(sa.Text, nullable=False)
    disabled = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class LlmPayload(Base):
    __tablename__ = "llm_payloads"
    __table_args__ = (
        sa.Index("idx_payloads_session", "session_id", "seq"),
        sa.Index("uq_payloads_session_loop", "session_id", "loop_name", unique=True),
    )

    id = sa.Column(sa.Text, primary_key=True)
    session_id = sa.Column(sa.Text, nullable=False)
    loop_name = sa.Column(sa.Text, nullable=False, server_default="root")
    chat_run_id = sa.Column(sa.Text, nullable=True)
    seq = sa.Column(sa.Integer, nullable=False)
    model = sa.Column(sa.Text, nullable=False)
    request_body_json = sa.Column(sa.Text, nullable=True)
    message_count = sa.Column(sa.Integer, nullable=True)
    tools_count = sa.Column(sa.Integer, nullable=True)
    response_summary_json = sa.Column(sa.Text, nullable=True)
    started_at = sa.Column(sa.Text, nullable=False)
    finished_at = sa.Column(sa.Text, nullable=True)
    duration_ms = sa.Column(sa.Integer, nullable=True)
    error = sa.Column(sa.Text, nullable=True)
    source = sa.Column(sa.Text, nullable=True, server_default="ui")
    prompt_tokens = sa.Column(sa.Integer, nullable=True)
    completion_tokens = sa.Column(sa.Integer, nullable=True)
    cached_tokens = sa.Column(sa.Integer, nullable=True)
    request_url = sa.Column(sa.Text, nullable=True)
    decision_trace_json = sa.Column(sa.Text, nullable=True)


class LlmCallMetric(Base):
    __tablename__ = "llm_call_metrics"
    __table_args__ = (
        sa.Index("idx_llm_call_metrics_finished", "finished_at"),
        sa.Index("idx_llm_call_metrics_session", "session_id", "finished_at"),
    )

    id = sa.Column(sa.Text, primary_key=True)
    session_id = sa.Column(sa.Text, nullable=False)
    loop_name = sa.Column(sa.Text, nullable=False)
    chat_run_id = sa.Column(sa.Text, nullable=True)
    model = sa.Column(sa.Text, nullable=False)
    source = sa.Column(sa.Text, nullable=False, server_default="ui")
    node_id = sa.Column(sa.Text, nullable=True)
    finished_at = sa.Column(sa.Text, nullable=False)
    duration_ms = sa.Column(sa.Integer, nullable=True)
    stream_duration_ms = sa.Column(sa.Integer, nullable=True)
    error = sa.Column(sa.Text, nullable=True)
    prompt_tokens = sa.Column(sa.Integer, nullable=True)
    completion_tokens = sa.Column(sa.Integer, nullable=True)
    cached_tokens = sa.Column(sa.Integer, nullable=True)


class PayloadAnnotation(Base):
    __tablename__ = "payload_annotations"
    __table_args__ = (
        sa.Index("idx_annotations_payload", "payload_id"),
        sa.Index("idx_annotations_session", "session_id"),
    )

    id = sa.Column(sa.Text, primary_key=True)
    payload_id = sa.Column(
        sa.Text, sa.ForeignKey("llm_payloads.id", ondelete="CASCADE"), nullable=False
    )
    session_id = sa.Column(sa.Text, nullable=False)
    message_index = sa.Column(sa.Integer, nullable=True)
    anchor_text = sa.Column(sa.Text, nullable=False)
    anchor_offset = sa.Column(
        sa.Integer, nullable=True
    )
    anchor_length = sa.Column(sa.Integer, nullable=True)
    comment = sa.Column(sa.Text, nullable=False)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class QuickScenario(Base):
    __tablename__ = "quick_scenarios"
    __table_args__ = (
        sa.Index("idx_quick_scenarios_user_created", "user_id", "created_at"),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    user_id = sa.Column(sa.Text, nullable=False)
    name = sa.Column(sa.Text, nullable=False)
    prompt_template = sa.Column(sa.Text, nullable=False)
    skills_json = sa.Column(sa.Text, nullable=False, server_default="[]")
    preview_urls_json = sa.Column(sa.Text, nullable=False, server_default="[]")
    init_script = sa.Column(sa.Text, nullable=False, server_default="")
    icon = sa.Column(sa.Text, nullable=False, server_default="✨")
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class AgentBizRole(Base):
    __tablename__ = "agent_biz_role"
    __table_args__ = (
        sa.Index("idx_agent_biz_role_user_created", "user_id", "created_at"),
    )

    id = sa.Column(sa.Text, primary_key=True)
    user_id = sa.Column(sa.Text, nullable=False)
    name = sa.Column(sa.Text, nullable=False)
    icon = sa.Column(sa.Text, nullable=False, server_default="")
    agent_id = sa.Column(sa.Text, nullable=False)
    solution_id = sa.Column(sa.Text, nullable=False)
    biz_role_id = sa.Column(sa.Text, nullable=False)
    agent_template = sa.Column(sa.Text, nullable=False, server_default="")
    initial_mode = sa.Column(sa.Text, nullable=True)
    skills_json = sa.Column(sa.Text, nullable=False, server_default="[]")
    skills_data_json = sa.Column(sa.Text, nullable=False, server_default="{}")
    skills_data_raw_json = sa.Column(sa.Text, nullable=False, server_default="{}")
    init_script = sa.Column(sa.Text, nullable=False, server_default="")
    layout_type = sa.Column(sa.Text, nullable=False, server_default="default")
    preview_urls_json = sa.Column(sa.Text, nullable=False, server_default="[]")
    runtime_provider = sa.Column(sa.Text, nullable=False, server_default="")
    visibility = sa.Column(sa.Text, nullable=False, server_default="workspace")
    instructions = sa.Column(sa.Text, nullable=False, server_default="")
    instantiated = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    instantiated_agent_id = sa.Column(sa.Text, nullable=True)
    instantiated_at = sa.Column(sa.Text, nullable=True)
    instantiate_error = sa.Column(sa.Text, nullable=True)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class AgentBizRoleSolution(Base):
    __tablename__ = "agent_biz_role_solution"

    solution_id = sa.Column(sa.Text, primary_key=True)
    solution_name = sa.Column(sa.Text, nullable=False)
    layout_type = sa.Column(sa.Text, nullable=False)
    initial_mode = sa.Column(sa.Text, nullable=True)
    role_ids_json = sa.Column(sa.Text, nullable=False, server_default="[]")
    synced_at = sa.Column(sa.Text, nullable=False)


class AgentBoardProject(Base):
    __tablename__ = "agent_board_project"
    __table_args__ = (
        sa.Index("idx_agent_board_project_user_created", "user_id", "created_at"),
        sa.Index(
            "uq_agent_board_project_workspace",
            "user_id",
            "workspace_key",
            unique=True,
        ),
        sa.Index(
            "uq_agent_board_project_owner_session",
            "owner_session_id",
            unique=True,
        ),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    user_id = sa.Column(sa.Text, nullable=False)
    name = sa.Column(sa.Text, nullable=False)
    description = sa.Column(sa.Text, nullable=False, server_default="")
    workspace_path = sa.Column(sa.Text, nullable=False, server_default="")
    workspace_key = sa.Column(sa.Text, nullable=False)
    create_mode = sa.Column(sa.Text, nullable=False, server_default="blank")
    status = sa.Column(sa.Text, nullable=False, server_default="pending")
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)
    is_favorite = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    owner_session_id = sa.Column(sa.Text, nullable=True)


class AgentBoardProjectMember(Base):
    """Collaboration members of a software-factory project.

    Membership is the read/write authorization unit. The creator is also a
    member row with role="owner"; only the owner may delete the project or
    remove members. All other capabilities are equal across members.
    """

    __tablename__ = "agent_board_project_member"
    __table_args__ = (
        sa.UniqueConstraint(
            "project_id", "user_id", name="idx_agent_board_member_uniq"
        ),
        sa.Index("idx_agent_board_member_user", "user_id"),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    project_id = sa.Column(
        sa.Integer,
        sa.ForeignKey("agent_board_project.id", ondelete="CASCADE"),
        nullable=False,
    )
    user_id = sa.Column(sa.Text, nullable=False)
    role = sa.Column(sa.Text, nullable=False, server_default="member")
    is_favorite = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    added_by = sa.Column(sa.Text, nullable=True)
    added_at = sa.Column(sa.Text, nullable=False)


class AgentBoardPendingMember(Base):
    """Collaborators chosen at hero-create time, before the project exists.

    Software-factory projects are created lazily when the agent runs
    ``blade project create`` (POST /projects/from-session). This table stashes
    the invited collaborators against the originating session so that, at the
    deterministic creation moment, they are applied to the new project. Rows
    are consumed (deleted) on project creation.
    """

    __tablename__ = "agent_board_pending_member"
    __table_args__ = (
        sa.UniqueConstraint(
            "session_id", "user_id", name="idx_agent_board_pending_member_uniq"
        ),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    session_id = sa.Column(sa.Text, nullable=False, index=True)
    user_id = sa.Column(sa.Text, nullable=False)
    created_at = sa.Column(sa.Text, nullable=False)


class AgentBoardProjectMarketVersion(Base):
    """Last known / in-flight blade-os marketplace version observed for a
    software-factory project's *current* marketplace listing — used by
    PublishService to detect whether a redeploy actually produced a new
    version (vs. redeploying identical content) before triggering the AI
    review-summary regeneration background task, and to arbitrate between
    concurrently in-flight regenerations for different versions of the same
    listing so an older, slower task can't overwrite a newer one's result
    with stale data.

    Tracking is scoped to ``listing_id``, not just ``project_id``: if a
    project's service is torn down and redeployed/republished, the new
    listing gets its own identity and version sequence starting from 1 — a
    stale ``last_known_version`` from the deleted listing must not keep
    blocking regeneration for the new one. A ``listing_id`` mismatch is
    treated as "never seen this listing before" and resets tracking.

    ``last_known_version`` only moves forward *within the same listing* (a
    completed run for version N can't be overwritten by one that started for
    version N-1 but finishes later). ``pending_version``/``pending_token``/
    ``pending_started_at`` track a claimed, in-flight attempt — the token is
    a fresh opaque value minted on every successful claim (including
    re-claims of the same version number after staleness), so a task that
    was reclaimed out from under a still-running older attempt can be told
    apart from the new claim: ownership checks compare the full
    (listing_id, version, token) tuple, not just the version number. A claim
    older than the caller's staleness threshold is treated as abandoned
    (process restart / crashed task) and can be reclaimed rather than
    blocking forever."""

    __tablename__ = "agent_board_project_market_version"

    project_id = sa.Column(
        sa.Integer,
        sa.ForeignKey("agent_board_project.id", ondelete="CASCADE"),
        primary_key=True,
    )
    listing_id = sa.Column(sa.Text, nullable=True)
    last_known_version = sa.Column(sa.Integer, nullable=True)
    pending_version = sa.Column(sa.Integer, nullable=True)
    pending_token = sa.Column(sa.Text, nullable=True)
    pending_started_at = sa.Column(sa.Text, nullable=True)
    updated_at = sa.Column(sa.Text, nullable=False)


class AgentBoardSession(Base):
    __tablename__ = "agent_board_session"
    __table_args__ = (
        sa.Index("idx_agent_board_session_project", "project_id", "created_at"),
        sa.UniqueConstraint("session_id", name="idx_agent_board_session_sid"),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    project_id = sa.Column(
        sa.Integer,
        sa.ForeignKey("agent_board_project.id", ondelete="CASCADE"),
        nullable=False,
    )
    session_id = sa.Column(sa.Text, nullable=False)
    session_type = sa.Column(sa.Text, nullable=False, server_default="")
    label = sa.Column(sa.Text, nullable=False, server_default="")
    solution_id = sa.Column(sa.Text, nullable=False, server_default="")
    biz_role_id = sa.Column(sa.Text, nullable=False, server_default="")
    created_at = sa.Column(sa.Text, nullable=False)
    board_task_id = sa.Column(sa.Integer, nullable=True)
    board_task_origin_session_id = sa.Column(sa.Text, nullable=True)


class AppDevPortLeaseRow(Base):
    """A stable service-to-port lease for an App Dev draft or project."""

    __tablename__ = "app_dev_port_lease"
    __table_args__ = (
        sa.UniqueConstraint(
            "host_id",
            "runtime_user_id",
            "host_port",
            name="uq_app_dev_port_lease_port",
        ),
        sa.Index(
            "idx_app_dev_port_lease_scope",
            "scope_kind",
            "scope_id",
            "runtime_user_id",
        ),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    host_id = sa.Column(sa.Text, nullable=False)
    scope_kind = sa.Column(sa.Text, nullable=False)
    scope_id = sa.Column(sa.Text, nullable=False)
    runtime_user_id = sa.Column(sa.Text, nullable=False)
    host_port = sa.Column(sa.Integer, nullable=False)
    preview_path = sa.Column(sa.Text, nullable=True)
    acquired_at = sa.Column(sa.Text, nullable=False)
    last_active_at = sa.Column(sa.Text, nullable=True)
    last_command = sa.Column(sa.Text, nullable=True)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class AgentBoardAgentConfig(Base):
    __tablename__ = "agent_board_agent_config"
    __table_args__ = (
        sa.UniqueConstraint(
            "project_id", "agent_key", name="idx_agent_board_agent_config_project_key"
        ),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    project_id = sa.Column(
        sa.Integer,
        sa.ForeignKey("agent_board_project.id", ondelete="CASCADE"),
        nullable=False,
    )
    agent_key = sa.Column(sa.Text, nullable=False)
    alias = sa.Column(sa.Text, nullable=False, server_default="")
    solution_id = sa.Column(sa.Text, nullable=False, server_default="")
    biz_role_id = sa.Column(sa.Text, nullable=False, server_default="")
    sort_order = sa.Column(sa.Integer, nullable=False, server_default=sa.text("0"))
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class AgentBoardTask(Base):
    __tablename__ = "agent_board_task"
    __table_args__ = (
        sa.Index(
            "idx_agent_board_task_project_status", "project_id", "status", "created_at"
        ),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    project_id = sa.Column(
        sa.Integer,
        sa.ForeignKey("agent_board_project.id", ondelete="CASCADE"),
        nullable=False,
    )
    title = sa.Column(sa.Text, nullable=False, server_default="")
    description = sa.Column(
        sa.Text, nullable=False, server_default=""
    )
    status = sa.Column(sa.Text, nullable=False, server_default="unassigned")
    assignee_type = sa.Column(sa.Text, nullable=False, server_default="user")
    assignee_name = sa.Column(sa.Text, nullable=False, server_default="")
    assignee_user_id = sa.Column(sa.Text, nullable=True)
    agent_config_id = sa.Column(
        sa.Integer,
        sa.ForeignKey("agent_board_agent_config.id", ondelete="SET NULL"),
        nullable=True,
    )
    session_id = sa.Column(sa.Text, nullable=True)
    solution_id = sa.Column(sa.Text, nullable=True)
    biz_role_id = sa.Column(sa.Text, nullable=True)
    execution_json = sa.Column(sa.Text, nullable=False, server_default="{}")
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)
    origin_session_id = sa.Column(sa.Text, nullable=True)
    active_run_id = sa.Column(sa.Integer, nullable=True)


class AgentBoardTaskRun(Base):
    __tablename__ = "agent_board_task_run"
    __table_args__ = (
        sa.UniqueConstraint(
            "task_id",
            "generation",
            name="uq_agent_board_task_run_generation",
        ),
        sa.Index(
            "idx_agent_board_task_run_state",
            "state",
            "updated_at",
        ),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    project_id = sa.Column(
        sa.Integer,
        sa.ForeignKey("agent_board_project.id", ondelete="CASCADE"),
        nullable=False,
    )
    task_id = sa.Column(
        sa.Integer,
        sa.ForeignKey("agent_board_task.id", ondelete="CASCADE"),
        nullable=False,
    )
    generation = sa.Column(sa.Integer, nullable=False)
    # New rows bind an execution generation. This column records only the
    # runner's outcome; old open values are read by the one-time upgrade.
    state = sa.Column(sa.Text, nullable=False, server_default="queued")
    instruction = sa.Column(sa.Text, nullable=False, server_default="")
    session_id = sa.Column(sa.Text, nullable=True)
    solution_id = sa.Column(sa.Text, nullable=False, server_default="")
    biz_role_id = sa.Column(sa.Text, nullable=False, server_default="")
    origin_session_id = sa.Column(sa.Text, nullable=True)
    execution_json = sa.Column(sa.Text, nullable=False, server_default="{}")
    error = sa.Column(sa.Text, nullable=False, server_default="")
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)
    runner_run_id = sa.Column(sa.Text, nullable=True)


class AgentBoardTaskEvent(Base):
    __tablename__ = "agent_board_task_event"
    __table_args__ = (
        sa.Index(
            "idx_agent_board_task_event_task_created",
            "project_id",
            "task_id",
            "created_at",
        ),
        sa.UniqueConstraint(
            "task_id",
            "session_id",
            "source_id",
            name="idx_agent_board_task_event_source",
        ),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    project_id = sa.Column(
        sa.Integer,
        sa.ForeignKey("agent_board_project.id", ondelete="CASCADE"),
        nullable=False,
    )
    task_id = sa.Column(
        sa.Integer,
        sa.ForeignKey("agent_board_task.id", ondelete="CASCADE"),
        nullable=False,
    )
    session_id = sa.Column(sa.Text, nullable=False, server_default="")
    source_id = sa.Column(sa.Text, nullable=False, server_default="")
    kind = sa.Column(sa.Text, nullable=False, server_default="")
    description = sa.Column(sa.Text, nullable=False, server_default="")
    err_msg = sa.Column(sa.Text, nullable=False, server_default="")
    actor = sa.Column(
        sa.Text, nullable=False, server_default="agent"
    )
    payload_json = sa.Column(sa.Text, nullable=False, server_default="")
    created_at = sa.Column(sa.Text, nullable=False)
    run_id = sa.Column(
        sa.Integer,
        sa.ForeignKey("agent_board_task_run.id", ondelete="CASCADE"),
        nullable=True,
    )


class SandboxPortPoolRow(Base):
    __tablename__ = "sandbox_port_pool"
    __table_args__ = (sa.Index("idx_sandbox_port_user", "host_id", "user_id"),)

    host_id = sa.Column(sa.Text, primary_key=True)
    host_port = sa.Column(sa.Integer, primary_key=True)
    user_id = sa.Column(sa.Text, nullable=True)
    allocated_at = sa.Column(sa.Float, nullable=True)
    released_at = sa.Column(sa.Float, nullable=True)


class SessionActivityLeaseRow(Base):
    """Shared, expiring lease proving a session is currently running."""

    __tablename__ = "session_activity_lease"
    __table_args__ = (
        sa.Index("idx_session_activity_lease_expiry", "status", "expires_at"),
    )

    session_id = sa.Column(
        sa.Text,
        sa.ForeignKey("sessions.id", ondelete="CASCADE"),
        primary_key=True,
    )
    owner_id = sa.Column(sa.Text, nullable=False)
    lease_token = sa.Column(sa.Text, nullable=False)
    generation = sa.Column(sa.Integer, nullable=False, server_default=sa.text("1"))
    status = sa.Column(sa.Text, nullable=False, server_default="running")
    heartbeat_at = sa.Column(sa.Text, nullable=False)
    expires_at = sa.Column(sa.Text, nullable=False)
    started_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class AppAnalyticsApp(Base):
    __tablename__ = "app_analytics_apps"

    app_id = sa.Column(sa.Text, primary_key=True)
    service_key = sa.Column(sa.Text, nullable=True, unique=True, index=True)
    short_id = sa.Column(sa.Text, nullable=True, unique=True, index=True)
    url_label = sa.Column(sa.Text, nullable=True)
    owner_id = sa.Column(sa.Text, nullable=False, index=True)
    session_id = sa.Column(sa.Text, nullable=True, index=True)
    app_name = sa.Column(sa.Text, nullable=False, server_default="")
    name = sa.Column(sa.Text, nullable=False, server_default="")
    deployment_id = sa.Column(sa.Text, nullable=True)
    service_url = sa.Column(sa.Text, nullable=True)
    status = sa.Column(sa.Text, nullable=False, server_default="")
    enabled = sa.Column(sa.Boolean, nullable=False, server_default=sa.true())
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class AppAnalyticsEvent(Base):
    __tablename__ = "app_analytics_events"
    __table_args__ = (
        sa.Index("idx_app_analytics_event_app_time", "app_id", "occurred_at"),
        sa.Index("idx_app_analytics_event_app_visitor", "app_id", "visitor_hash"),
    )

    event_id = sa.Column(sa.Text, primary_key=True)
    app_id = sa.Column(sa.Text, nullable=False)
    deployment_id = sa.Column(sa.Text, nullable=True)
    event_type = sa.Column(sa.Text, nullable=False)
    route = sa.Column(sa.Text, nullable=False, server_default="/")
    title = sa.Column(sa.Text, nullable=False, server_default="")
    visitor_hash = sa.Column(sa.Text, nullable=False)
    occurred_at = sa.Column(sa.Text, nullable=False)
    received_at = sa.Column(sa.Text, nullable=False)


class OpsBatch(Base):
    __tablename__ = "ops_batch"
    __table_args__ = (
        sa.UniqueConstraint("lease_key", name="uq_ops_batch_lease_key"),
        sa.Index("idx_ops_batch_status_started", "status", "started_at"),
    )

    id = sa.Column(sa.Text, primary_key=True)
    trigger_type = sa.Column(sa.Text, nullable=False)
    started_at = sa.Column(sa.Text, nullable=False)
    analysis_start = sa.Column(sa.Text, nullable=True)
    analysis_end = sa.Column(sa.Text, nullable=True)
    finished_at = sa.Column(sa.Text, nullable=True)
    session_count = sa.Column(sa.Integer, nullable=False, server_default=sa.text("0"))
    status = sa.Column(sa.Text, nullable=False, server_default="running")
    error = sa.Column(sa.Text, nullable=True)
    ba_version = sa.Column(sa.Text, nullable=True)
    sandbox_version = sa.Column(sa.Text, nullable=True)
    owner = sa.Column(sa.Text, nullable=False)
    heartbeat_at = sa.Column(sa.Text, nullable=False)
    lease_expires_at = sa.Column(sa.Text, nullable=False)
    lease_key = sa.Column(sa.Text, nullable=True)
    result_yaml = sa.Column(sa.Text, nullable=True)
    parse_error = sa.Column(sa.Text, nullable=True)


class OpsSessionAnalysis(Base):
    __tablename__ = "ops_session_analysis"
    __table_args__ = (sa.PrimaryKeyConstraint("batch_id", "session_id"),)

    batch_id = sa.Column(sa.Text, sa.ForeignKey("ops_batch.id", ondelete="CASCADE"), nullable=False)
    session_id = sa.Column(sa.Text, nullable=False)
    task_labels_json = sa.Column(sa.Text, nullable=False, server_default="[]")
    capabilities_json = sa.Column(sa.Text, nullable=False, server_default="[]")
    detour = sa.Column(sa.Boolean, nullable=True)
    stuck_at = sa.Column(sa.Text, nullable=True)
    inspected = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    issue_fields_json = sa.Column(sa.Text, nullable=False, server_default="{}")


class OpsTag(Base):
    __tablename__ = "ops_tag"
    __table_args__ = (sa.UniqueConstraint("name", name="uq_ops_tag_name"),)

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    name = sa.Column(sa.Text, nullable=False)
    type = sa.Column(sa.Text, nullable=False)
    description = sa.Column(sa.Text, nullable=False, server_default="")
    source = sa.Column(sa.Text, nullable=False, server_default="agent")


class OpsSessionTag(Base):
    __tablename__ = "ops_session_tag"
    __table_args__ = (sa.PrimaryKeyConstraint("batch_id", "session_id", "tag_id"),)

    batch_id = sa.Column(sa.Text, sa.ForeignKey("ops_batch.id", ondelete="CASCADE"), nullable=False)
    session_id = sa.Column(sa.Text, nullable=False)
    tag_id = sa.Column(sa.Integer, sa.ForeignKey("ops_tag.id", ondelete="CASCADE"), nullable=False)


class OpsIssue(Base):
    __tablename__ = "ops_issue"

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    batch_id = sa.Column(sa.Text, sa.ForeignKey("ops_batch.id", ondelete="CASCADE"), nullable=False)
    tag_id = sa.Column(sa.Integer, sa.ForeignKey("ops_tag.id", ondelete="SET NULL"), nullable=True)
    description = sa.Column(sa.Text, nullable=False, server_default="")
    root_cause = sa.Column(sa.Text, nullable=False, server_default="")
    verification = sa.Column(sa.Text, nullable=False, server_default="")
    impact_count = sa.Column(sa.Integer, nullable=False, server_default=sa.text("0"))


class OpsIssueSession(Base):
    __tablename__ = "ops_issue_session"
    __table_args__ = (sa.PrimaryKeyConstraint("issue_id", "session_id"),)

    issue_id = sa.Column(sa.Integer, sa.ForeignKey("ops_issue.id", ondelete="CASCADE"), nullable=False)
    session_id = sa.Column(sa.Text, nullable=False)


class OpsFailureEvent(Base):
    __tablename__ = "ops_failure_event"
    __table_args__ = (sa.Index("idx_ops_failure_event_batch_session", "batch_id", "session_id"),)

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    batch_id = sa.Column(sa.Text, sa.ForeignKey("ops_batch.id", ondelete="CASCADE"), nullable=False)
    session_id = sa.Column(sa.Text, nullable=False)
    occurred_at = sa.Column(sa.Text, nullable=True)
    command = sa.Column(sa.Text, nullable=False, server_default="")
    exit_code = sa.Column(sa.Integer, nullable=True)
    error_summary = sa.Column(sa.Text, nullable=False, server_default="")


class OpsSettings(Base):
    __tablename__ = "ops_settings"

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    auto_enabled = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    run_at_utc = sa.Column(sa.Text, nullable=False, server_default="19:00")


class ChatRoom(Base):
    __tablename__ = "chat_room"
    __table_args__ = (
        sa.Index("idx_chat_room_created_by", "created_by", "created_at"),
    )

    id = sa.Column(sa.Text, primary_key=True)
    name = sa.Column(sa.Text, nullable=False)
    created_by = sa.Column(sa.Text, nullable=False)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)
    archived_at = sa.Column(sa.Text, nullable=True)
    stage_file = sa.Column(sa.Text, nullable=False, server_default="")
    stage_holder_member_id = sa.Column(sa.Text, nullable=False, server_default="")
    stage_since = sa.Column(sa.Text, nullable=False, server_default="")
    agent_turn_limit = sa.Column(sa.Integer, nullable=False, server_default="20")


class ChatRoomMember(Base):
    """房间成员：人或智能体。

    ``display_name`` / ``avatar_url`` 是**加入时的快照**，不是来源配置的引用。
    智能体的来源（AgentBizRole）改名后，历史消息的署名不应该跟着变。

    移除是软删（``removed_at``）：权限立即失效，但历史消息与提及记录仍能解析出
    这个成员是谁。
    """

    __tablename__ = "chat_room_member"
    __table_args__ = (
        sa.Index("idx_chat_room_member_room", "room_id"),
        sa.Index("idx_chat_room_member_user", "user_id"),
        sa.Index(
            "uq_chat_room_member_active_user",
            "room_id",
            "user_id",
            unique=True,
            sqlite_where=sa.text("removed_at IS NULL AND kind = 'user'"),
            postgresql_where=sa.text("removed_at IS NULL AND kind = 'user'"),
        ),
        sa.Index(
            "uq_chat_room_member_active_name",
            "room_id",
            "display_name",
            unique=True,
            sqlite_where=sa.text("removed_at IS NULL"),
            postgresql_where=sa.text("removed_at IS NULL"),
        ),
    )

    id = sa.Column(sa.Text, primary_key=True)
    room_id = sa.Column(
        sa.Text, sa.ForeignKey("chat_room.id", ondelete="CASCADE"), nullable=False
    )
    kind = sa.Column(sa.Text, nullable=False)
    user_id = sa.Column(sa.Text, nullable=False)
    agent_ref = sa.Column(sa.Text, nullable=False, server_default="")
    session_id = sa.Column(sa.Text, nullable=True)
    display_name = sa.Column(sa.Text, nullable=False)
    avatar_url = sa.Column(sa.Text, nullable=False, server_default="")
    icon = sa.Column(sa.Text, nullable=False, server_default="")
    source_name = sa.Column(sa.Text, nullable=False, server_default="")
    delivery_mode = sa.Column(sa.Text, nullable=False, server_default="duty")
    wake_prompt = sa.Column(sa.Text, nullable=False, server_default="")
    added_by = sa.Column(sa.Text, nullable=False)
    joined_at = sa.Column(sa.Text, nullable=False)
    removed_at = sa.Column(sa.Text, nullable=True)


class ChatRoomMessage(Base):
    """群消息流——房间的唯一事实源，人和智能体读的是同一份。

    ``seq`` 在房间内单调递增，是平台对消费方的**唯一保证**：重复拉到同一批消息由
    消费方自己按 seq 去重。平台不为任何成员保存读取游标。
    """

    __tablename__ = "chat_room_message"
    __table_args__ = (
        sa.UniqueConstraint("room_id", "seq", name="uq_chat_room_message_seq"),
        sa.Index("idx_chat_room_message_room_seq", "room_id", "seq"),
    )

    id = sa.Column(sa.Text, primary_key=True)
    room_id = sa.Column(
        sa.Text, sa.ForeignKey("chat_room.id", ondelete="CASCADE"), nullable=False
    )
    seq = sa.Column(sa.Integer, nullable=False)
    author_member_id = sa.Column(sa.Text, nullable=False)
    text = sa.Column(sa.Text, nullable=False, server_default="")
    mentions_json = sa.Column(sa.Text, nullable=False, server_default="[]")
    attachments_json = sa.Column(sa.Text, nullable=False, server_default="[]")
    in_reply_to_seq = sa.Column(sa.Integer, nullable=True)
    created_at = sa.Column(sa.Text, nullable=False)


class ChatRoomBuiltinAgentState(Base):
    __tablename__ = "chat_room_builtin_agent_state"

    member_id = sa.Column(sa.Text, primary_key=True)
    last_ingested_seq = sa.Column(sa.Integer, nullable=False, server_default="0")
    updated_at = sa.Column(sa.Text, nullable=False)


class PluginInstallationRow(Base):
    """Hub installation mirrored by the cold path for Go invocation admission."""

    __tablename__ = "plugin_installation"

    org_id = sa.Column(sa.Text, primary_key=True)
    owner_id = sa.Column(sa.Text, primary_key=True)
    plugin_id = sa.Column(sa.Text, primary_key=True)
    digest = sa.Column(sa.Text, nullable=False)
    package_root = sa.Column(sa.Text, nullable=True)


class PackVersionRow(Base):
    """Immutable account pack releases; Go owns validation and composition."""

    __tablename__ = "pack_version"
    name = sa.Column(sa.Text, primary_key=True)
    version = sa.Column(sa.Text, primary_key=True)
    manifest = sa.Column(sa.Text, nullable=False)
    files = sa.Column(sa.Text, nullable=False)
    digest = sa.Column(sa.Text, nullable=False)
    author_user_id = sa.Column(sa.Text, nullable=False)
    created_at = sa.Column(sa.Text, nullable=False)


class PackInstallRow(Base):
    __tablename__ = "pack_install"
    __table_args__ = (
        sa.ForeignKeyConstraint(["name", "version"], ["pack_version.name", "pack_version.version"]),
    )
    user_id = sa.Column(sa.Text, primary_key=True)
    name = sa.Column(sa.Text, primary_key=True)
    version = sa.Column(sa.Text, nullable=False)
    enabled = sa.Column(sa.Boolean, nullable=False)
    source = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class PackEventRow(Base):
    __tablename__ = "pack_event"
    __table_args__ = (
        sa.UniqueConstraint("user_id", "pack", "dedupe_key"),
        sa.Index("idx_pack_event_pending", "status", "created_at"),
    )
    id = sa.Column(sa.Text, primary_key=True)
    user_id = sa.Column(sa.Text, nullable=False)
    pack = sa.Column(sa.Text, nullable=False)
    version = sa.Column(sa.Text, nullable=False)
    dedupe_key = sa.Column(sa.Text, nullable=False)
    type = sa.Column(sa.Text, nullable=False)
    payload = sa.Column(sa.Text, nullable=False)
    status = sa.Column(sa.Text, nullable=False)
    reason = sa.Column(sa.Text, nullable=False)
    planned = sa.Column(sa.Boolean, nullable=False)
    created_at = sa.Column(sa.Text, nullable=False)


class PackHookKeyRow(Base):
    """Hashed message credentials and rate counters, written by Go."""

    __tablename__ = "pack_hook_key"
    user_id = sa.Column(sa.Text, primary_key=True)
    pack = sa.Column(sa.Text, primary_key=True)
    key_hash = sa.Column(sa.Text, nullable=False, unique=True)
    minute = sa.Column(sa.BigInteger, nullable=False, server_default="0")
    requests = sa.Column(sa.Integer, nullable=False, server_default="0")


class PackRouteRow(Base):
    __tablename__ = "pack_route"
    user_id = sa.Column(sa.Text, primary_key=True)
    pack = sa.Column(sa.Text, primary_key=True)
    tag = sa.Column(sa.Text, primary_key=True)
    session_id = sa.Column(sa.Text, primary_key=True)
    title = sa.Column(sa.Text, nullable=False)
    ready = sa.Column(sa.Boolean, nullable=False)


class PackDeliveryRow(Base):
    __tablename__ = "pack_delivery"
    event_id = sa.Column(sa.Text, sa.ForeignKey("pack_event.id"), primary_key=True)
    session_id = sa.Column(sa.Text, primary_key=True)
    request_id = sa.Column(sa.Text, nullable=False)
    message = sa.Column(sa.Text, nullable=False)
    status = sa.Column(sa.Text, nullable=False)
    source = sa.Column(sa.Text, nullable=False)


class PackDailyLimitRow(Base):
    __tablename__ = "pack_daily_limit"
    user_id = sa.Column(sa.Text, primary_key=True)
    pack = sa.Column(sa.Text, primary_key=True)
    day = sa.Column(sa.Text, primary_key=True)
    wakeups = sa.Column(sa.Integer, nullable=False)


class PackTagLimitRow(Base):
    __tablename__ = "pack_tag_limit"
    user_id = sa.Column(sa.Text, primary_key=True)
    pack = sa.Column(sa.Text, primary_key=True)
    tag = sa.Column(sa.Text, primary_key=True)
    turns = sa.Column(sa.Integer, nullable=False)
    user_marks = sa.Column(sa.Text, nullable=False)


class PackRecordRow(Base):
    __tablename__ = "pack_record"
    user_id = sa.Column(sa.Text, primary_key=True)
    pack = sa.Column(sa.Text, primary_key=True)
    collection = sa.Column(sa.Text, primary_key=True)
    id = sa.Column(sa.Text, primary_key=True)
    data = sa.Column(sa.Text, nullable=False)
    rev = sa.Column(sa.Integer, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)

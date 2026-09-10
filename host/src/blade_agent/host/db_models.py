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


# ---------------------------------------------------------------------------
# sessions/index.py :: SessionIndex（工作包 02）
# ---------------------------------------------------------------------------


class SessionRow(Base):
    __tablename__ = "sessions"
    __table_args__ = (
        sa.Index("idx_sessions_chat_project", "chat_project_id"),
        sa.Index("idx_sessions_user_updated", "user_id", "updated_at"),
        sa.Index("idx_sessions_status_updated", "status", "updated_at"),
    )

    id = sa.Column(sa.Text, primary_key=True)
    intent = sa.Column(sa.Text, nullable=False)
    status = sa.Column(sa.Text, nullable=False, server_default="created")
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)
    plan_summary = sa.Column(sa.Text, nullable=True)
    user_id = sa.Column(sa.Text, nullable=True)
    solution_id = sa.Column(sa.Text, nullable=True)
    solution_identity_json = sa.Column(sa.Text, nullable=True)
    biz_role_id = sa.Column(sa.Text, nullable=True)
    template_id = sa.Column(sa.Text, nullable=True)
    entry_type = sa.Column(sa.Text, nullable=True)  # 遗留列，已被 template_id 取代
    last_sequence = sa.Column(sa.Integer, nullable=False, server_default=sa.text("0"))
    model = sa.Column(sa.Text, nullable=True)
    shared = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    primary_skill_id = sa.Column(sa.Text, nullable=True)
    bound_skill_id = sa.Column(sa.Text, nullable=True)
    replay_state = sa.Column(sa.Text, nullable=True)  # JSON-as-text
    is_pinned = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    pinned_at = sa.Column(sa.Text, nullable=True)
    is_example = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    memory_enabled = sa.Column(sa.Boolean, nullable=False, server_default=sa.true())
    is_persistent = sa.Column(sa.Boolean, nullable=True, server_default=sa.false())
    is_headless = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    session_env = sa.Column(sa.Text, nullable=True)  # JSON-as-text
    plugin_selection = sa.Column(sa.Text, nullable=True)  # Internal session meta; JSON list
    compaction_ratio = sa.Column(sa.Float, nullable=True)
    workspace_id = sa.Column(sa.Text, nullable=True)
    workspace_path = sa.Column(sa.Text, nullable=True)
    disable_tools_json = sa.Column(sa.Text, nullable=False, server_default="[]")
    feedback_eligible_entry_id = sa.Column(sa.Text, nullable=True)
    ba_version = sa.Column(sa.Text, nullable=True)
    sandbox_version = sa.Column(sa.Text, nullable=True)
    chat_project_id = sa.Column(
        sa.Text,
        nullable=True,
    )


class ChatProjectRow(Base):
    """Owner-scoped projects used by ordinary chat sessions."""

    __tablename__ = "chat_projects"
    __table_args__ = (sa.Index("idx_chat_projects_user_updated", "user_id", "updated_at"),)

    id = sa.Column(sa.Text, primary_key=True)
    user_id = sa.Column(sa.Text, nullable=False)
    name = sa.Column(sa.Text, nullable=False)
    instructions = sa.Column(sa.Text, nullable=False, server_default="")
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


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


# ---------------------------------------------------------------------------
# memory/store.py :: MemoryStore（工作包 02）
# ---------------------------------------------------------------------------


class MemoryRow(Base):
    __tablename__ = "memories"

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


# ---------------------------------------------------------------------------
# sessions/payload_log_store.py :: PayloadLogStore（请求快照 + 调用统计）
# ---------------------------------------------------------------------------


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
    # 正文搬到 workspace/.payloads 下的文件（见 sessions/_payload_bodies.py）。
    # 这一列只为老库保留，新写入一律为 NULL——每轮重写全量消息历史会把主库 WAL 顶爆。
    request_body_json = sa.Column(sa.Text, nullable=True)
    # 列表视图只要这两个计数；此前它为了算这两个整数把每行完整正文都捞出来解析一遍。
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
    # 方言决策与历史自愈的留痕：只看请求体看不出"为什么是这个请求体"。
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
    finished_at = sa.Column(sa.Text, nullable=False)
    duration_ms = sa.Column(sa.Integer, nullable=True)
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
    )  # 老库曾 NOT NULL，重建迁移已放开
    anchor_length = sa.Column(sa.Integer, nullable=True)
    comment = sa.Column(sa.Text, nullable=False)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


# ---------------------------------------------------------------------------
# quick_scenarios/store.py :: QuickScenarioStore（工作包 03）
# ---------------------------------------------------------------------------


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


# ---------------------------------------------------------------------------
# agent_biz_role/store.py :: AgentBizRoleStore（工作包 03）
# ---------------------------------------------------------------------------


class AgentBizRole(Base):
    __tablename__ = "agent_biz_role"
    __table_args__ = (
        sa.Index("idx_agent_biz_role_user_created", "user_id", "created_at"),
    )

    id = sa.Column(sa.Text, primary_key=True)  # 应用生成 abr_<uuid12>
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


# ---------------------------------------------------------------------------
# agent_board/store.py :: AgentBoardStore（工作包 03）
# ---------------------------------------------------------------------------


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
    # 会话任务容器：普通对话没有软件工厂项目，也要能派子任务，于是给它建一条不可见的
    # 项目行当任务归属。设了这一列就是容器，为空才是真正的软件工厂项目。
    #
    # 容器**不写 agent_board_session 行**：`get_by_session()` 是全仓库"这个会话属于
    # 软件工厂项目"的判定（工作区解析、端口租约 scope、全文索引、导出、共享查看都靠
    # 它分支），容器要是走那条路，普通对话会被静默当成项目会话——搜索索引不再建、
    # 工作目录也不让改。所以容器只能从这一列反查。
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
    role = sa.Column(sa.Text, nullable=False, server_default="member")  # owner | member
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


class AgentBoardProjectRuntime(Base):
    """Immutable runtime binding owned by a software-factory project."""

    __tablename__ = "agent_board_project_runtime"

    project_id = sa.Column(
        sa.Integer,
        sa.ForeignKey("agent_board_project.id", ondelete="CASCADE"),
        primary_key=True,
    )
    runtime_type = sa.Column(sa.Text, nullable=False)
    daemon_id = sa.Column(sa.Text, nullable=True)
    bound_at = sa.Column(sa.Text, nullable=False)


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
    # 这条会话是为哪个看板任务开的、当时是从哪次对话发起的。建链接时写一次就不再
    # 改：任务上的 session_id 会被返工和接管覆盖，任务上的 origin_session_id 会在
    # 改派给人时被清空，都不能当作会话身份的来源。没有外键，任务删掉之后这条会话
    # 的来历也该留着。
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
    scope_kind = sa.Column(sa.Text, nullable=False)  # "session" | "project"
    scope_id = sa.Column(sa.Text, nullable=False)
    runtime_user_id = sa.Column(sa.Text, nullable=False)
    host_port = sa.Column(sa.Integer, nullable=False)
    preview_path = sa.Column(sa.Text, nullable=True)
    acquired_at = sa.Column(sa.Text, nullable=False)
    # 最近一次在沙盒里观测到这个端口有服务监听的时间；从未观测到时为空。
    last_active_at = sa.Column(sa.Text, nullable=True)
    # 最近一次观测到的命令行摘要，服务停止后保留，用来说明这个端口上跑过什么。
    last_command = sa.Column(sa.Text, nullable=True)
    # 最近一次观测到的监听进程工作目录。同一个项目下的并行任务各有自己的 worktree，
    # 端口归属只到项目一级，靠这个目录才说得清这个端口是哪个任务在用。
    last_cwd = sa.Column(sa.Text, nullable=True)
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
    )  # 历史 ALTER 补列
    status = sa.Column(sa.Text, nullable=False, server_default="unassigned")
    assignee_type = sa.Column(sa.Text, nullable=False, server_default="user")
    assignee_name = sa.Column(sa.Text, nullable=False, server_default="")
    # 弱关联：指派给用户时的结构化标识，仅供通知与"我的待办"提示，不作发起门禁
    assignee_user_id = sa.Column(sa.Text, nullable=True)  # 历史 ALTER 补列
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
    origin_session_id = sa.Column(sa.Text, nullable=True)  # 历史 ALTER 补列
    # Current-generation pointer. The run already owns task_id via a cascading
    # FK; adding the reverse FK would create a migration-order cycle.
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
    )  # 历史 ALTER 补列
    payload_json = sa.Column(sa.Text, nullable=False, server_default="")
    created_at = sa.Column(sa.Text, nullable=False)
    run_id = sa.Column(
        sa.Integer,
        sa.ForeignKey("agent_board_task_run.id", ondelete="CASCADE"),
        nullable=True,
    )


# ---------------------------------------------------------------------------
# services/sandbox_port_pool.py :: SandboxPortPool（工作包 04）
#
# 用户已拍板：进 PG，加 host_id 分区列（端口是宿主机本机资源，多实例部署时
# 按 host_id 隔离；单机部署 host_id 恒定，等价于原语义）。SQLite 存量库无
# host_id 列，主键不变（单机语义等价），仅补列+回填（01 §2 例外条款）。
# ---------------------------------------------------------------------------


class SandboxPortPoolRow(Base):
    __tablename__ = "sandbox_port_pool"
    __table_args__ = (sa.Index("idx_sandbox_port_user", "host_id", "user_id"),)

    host_id = sa.Column(sa.Text, primary_key=True)
    host_port = sa.Column(sa.Integer, primary_key=True)
    user_id = sa.Column(sa.Text, nullable=True)
    allocated_at = sa.Column(sa.Float, nullable=True)
    released_at = sa.Column(sa.Float, nullable=True)


# ---------------------------------------------------------------------------
# session_runtime（daemon 多实例 + session 运行时绑定）
# ---------------------------------------------------------------------------


class SessionRuntimeRow(Base):
    __tablename__ = "session_runtime"

    session_id = sa.Column(sa.Text, primary_key=True)
    runtime_type = sa.Column(sa.Text, nullable=False)  # "sandbox" | "daemon" | "native"
    daemon_id = sa.Column(sa.Text, nullable=True)  # FK → daemon_instances.id
    agent_runtime_id = sa.Column(sa.Text, nullable=True)
    provider_thread_id = sa.Column(sa.Text, nullable=True)
    blade_home = sa.Column(sa.Text, nullable=True)
    bound_at = sa.Column(sa.Text, nullable=False)
    runtime_generation = sa.Column(sa.Integer, nullable=False, server_default=sa.text("1"))
    runtime_state = sa.Column(sa.Text, nullable=False, server_default="active")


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


# ---------------------------------------------------------------------------
# Platform-managed analytics for published applications
# ---------------------------------------------------------------------------


class AppAnalyticsApp(Base):
    __tablename__ = "app_analytics_apps"

    app_id = sa.Column(sa.Text, primary_key=True)
    service_key = sa.Column(sa.Text, nullable=True, unique=True, index=True)
    # 已发布应用对外域名里用的短标识（{product_name}-{short_id}.<域名>）。首次建行时
    # 生成、之后随重新发布保持不变——行按 service_key(项目派生) 唯一，所以同一项目多次
    # 发布 short_id 恒定，对外访问地址不会变。老库该列为空，下次发布时补齐。
    short_id = sa.Column(sa.Text, nullable=True, unique=True, index=True)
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


# ---------------------------------------------------------------------------
# Operations analytics (rebuildable projection)
# ---------------------------------------------------------------------------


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
    # A single non-null value is the database-enforced active lease.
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

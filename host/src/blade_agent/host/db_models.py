"""host 侧数据的 ORM 模型——27 张表的唯一 schema 来源。

覆盖范围见 docs/specs/260710-host-pg-migration/00-总体计划.md §3。与 server 侧
14 张平台表（``blade_agent.server.db_models``）共用本模块声明的 ``Base``/metadata、
同一条 Alembic 版本链。

只用可移植列类型:Text/Integer/Boolean/Float。时间戳一律 Text(应用层 ISO 字符串
写入,见各 store)——包括 ``vibe_coding_deploy.created_at``，原 SQLite DDL 是
``DEFAULT (datetime('now'))``（SQLite 专属函数，不可移植），改为应用层写入。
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

    id = sa.Column(sa.Text, primary_key=True)
    intent = sa.Column(sa.Text, nullable=False)
    status = sa.Column(sa.Text, nullable=False, server_default="created")
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)
    plan_summary = sa.Column(sa.Text, nullable=True)
    user_id = sa.Column(sa.Text, nullable=True)
    solution_id = sa.Column(sa.Text, nullable=True)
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
    compaction_ratio = sa.Column(sa.Float, nullable=True)
    workspace_id = sa.Column(sa.Text, nullable=True)
    disable_tools_json = sa.Column(sa.Text, nullable=False, server_default="[]")


class SessionShare(Base):
    __tablename__ = "session_shares"
    __table_args__ = (sa.Index("idx_session_shares_session", "session_id"),)

    token = sa.Column(sa.Text, primary_key=True)
    session_id = sa.Column(sa.Text, nullable=False)
    created_by = sa.Column(sa.Text, nullable=True)
    created_at = sa.Column(sa.Text, nullable=False)
    expires_at = sa.Column(sa.Text, nullable=True)
    revoked = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())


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


# ---------------------------------------------------------------------------
# sessions/payload_log_store.py :: PayloadLogStore（工作包 04，写入维持关闭）
# ---------------------------------------------------------------------------


class LlmPayload(Base):
    __tablename__ = "llm_payloads"
    __table_args__ = (sa.Index("idx_payloads_session", "session_id", "seq"),)

    id = sa.Column(sa.Text, primary_key=True)
    session_id = sa.Column(sa.Text, nullable=False)
    chat_run_id = sa.Column(sa.Text, nullable=True)
    seq = sa.Column(sa.Integer, nullable=False)
    model = sa.Column(sa.Text, nullable=False)
    request_body_json = sa.Column(sa.Text, nullable=False)
    response_summary_json = sa.Column(sa.Text, nullable=True)
    started_at = sa.Column(sa.Text, nullable=False)
    finished_at = sa.Column(sa.Text, nullable=True)
    duration_ms = sa.Column(sa.Integer, nullable=True)
    error = sa.Column(sa.Text, nullable=True)
    source = sa.Column(sa.Text, nullable=True, server_default="ui")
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
    anchor_offset = sa.Column(sa.Integer, nullable=True)  # 老库曾 NOT NULL，重建迁移已放开
    anchor_length = sa.Column(sa.Integer, nullable=True)
    comment = sa.Column(sa.Text, nullable=False)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


# ---------------------------------------------------------------------------
# quick_scenarios/store.py :: QuickScenarioStore（工作包 03）
# ---------------------------------------------------------------------------


class QuickScenario(Base):
    __tablename__ = "quick_scenarios"
    __table_args__ = (sa.Index("idx_quick_scenarios_user_created", "user_id", "created_at"),)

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
    __table_args__ = (sa.Index("idx_agent_biz_role_user_created", "user_id", "created_at"),)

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
# vibe_coding/store.py :: VibeCodingConfigStore（工作包 03）
# ---------------------------------------------------------------------------


class VibeCodingConfig(Base):
    __tablename__ = "vibe_coding_config"

    session_id = sa.Column(sa.Text, primary_key=True)
    name = sa.Column(sa.Text, nullable=True)
    coding_template = sa.Column(sa.Text, nullable=True)
    test_port = sa.Column(sa.Integer, nullable=True)
    deploy_port = sa.Column(sa.Integer, nullable=True)
    deploy_version = sa.Column(sa.Text, nullable=True)
    max_version = sa.Column(sa.Text, nullable=True)
    test_service = sa.Column(sa.Text, nullable=True)
    deploy_service = sa.Column(sa.Text, nullable=True)


class VibeCodingDeploy(Base):
    __tablename__ = "vibe_coding_deploy"
    __table_args__ = (
        sa.UniqueConstraint("session_id", "version", name="uq_vibe_coding_deploy_version"),
        sa.Index("idx_vibe_coding_deploy_session_id", "session_id"),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    session_id = sa.Column(
        sa.Text, sa.ForeignKey("vibe_coding_config.session_id", ondelete="CASCADE"), nullable=False
    )
    version = sa.Column(sa.Text, nullable=False)
    release_path = sa.Column(sa.Text, nullable=False)
    note = sa.Column(sa.Text, nullable=True)
    # 原 SQLite DDL: DEFAULT (datetime('now'))——SQLite 专属函数，不可移植。
    # 不设 server_default，改为应用层写入 ISO 字符串（见 03 §4）。
    created_at = sa.Column(sa.Text, nullable=False)


# ---------------------------------------------------------------------------
# agent_board/store.py :: AgentBoardStore（工作包 03）
# ---------------------------------------------------------------------------


class AgentBoardProject(Base):
    __tablename__ = "agent_board_project"
    __table_args__ = (sa.Index("idx_agent_board_project_user_created", "user_id", "created_at"),)

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    user_id = sa.Column(sa.Text, nullable=False)
    name = sa.Column(sa.Text, nullable=False)
    description = sa.Column(sa.Text, nullable=False, server_default="")
    dir_path = sa.Column(sa.Text, nullable=False, server_default="")
    create_mode = sa.Column(sa.Text, nullable=False, server_default="blank")
    gitea_repo = sa.Column(sa.Text, nullable=False, server_default="")
    status = sa.Column(sa.Text, nullable=False, server_default="pending")
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)
    gitea_host = sa.Column(sa.Text, nullable=False, server_default="")  # 历史 ALTER 补列
    gitea_pat = sa.Column(sa.Text, nullable=False, server_default="")  # 历史 ALTER 补列


class AgentBoardSession(Base):
    __tablename__ = "agent_board_session"
    __table_args__ = (
        sa.Index("idx_agent_board_session_project", "project_id", "created_at"),
        sa.UniqueConstraint("session_id", name="idx_agent_board_session_sid"),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    project_id = sa.Column(
        sa.Integer, sa.ForeignKey("agent_board_project.id", ondelete="CASCADE"), nullable=False
    )
    session_id = sa.Column(sa.Text, nullable=False)
    session_type = sa.Column(sa.Text, nullable=False, server_default="")
    label = sa.Column(sa.Text, nullable=False, server_default="")
    solution_id = sa.Column(sa.Text, nullable=False, server_default="")
    biz_role_id = sa.Column(sa.Text, nullable=False, server_default="")
    created_at = sa.Column(sa.Text, nullable=False)


class AgentBoardAgentConfig(Base):
    __tablename__ = "agent_board_agent_config"
    __table_args__ = (
        sa.UniqueConstraint(
            "project_id", "agent_key", name="idx_agent_board_agent_config_project_key"
        ),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    project_id = sa.Column(
        sa.Integer, sa.ForeignKey("agent_board_project.id", ondelete="CASCADE"), nullable=False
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
        sa.Index("idx_agent_board_task_project_status", "project_id", "status", "created_at"),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    project_id = sa.Column(
        sa.Integer, sa.ForeignKey("agent_board_project.id", ondelete="CASCADE"), nullable=False
    )
    title = sa.Column(sa.Text, nullable=False, server_default="")
    description = sa.Column(sa.Text, nullable=False, server_default="")  # 历史 ALTER 补列
    status = sa.Column(sa.Text, nullable=False, server_default="unassigned")
    assignee_type = sa.Column(sa.Text, nullable=False, server_default="user")
    assignee_name = sa.Column(sa.Text, nullable=False, server_default="")
    agent_config_id = sa.Column(
        sa.Integer, sa.ForeignKey("agent_board_agent_config.id", ondelete="SET NULL"), nullable=True
    )
    session_id = sa.Column(sa.Text, nullable=True)
    solution_id = sa.Column(sa.Text, nullable=True)
    biz_role_id = sa.Column(sa.Text, nullable=True)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)
    origin_session_id = sa.Column(sa.Text, nullable=True)  # 历史 ALTER 补列


class AgentBoardTaskEvent(Base):
    __tablename__ = "agent_board_task_event"
    __table_args__ = (
        sa.Index(
            "idx_agent_board_task_event_task_created", "project_id", "task_id", "created_at"
        ),
        sa.UniqueConstraint(
            "task_id", "session_id", "source_id", name="idx_agent_board_task_event_source"
        ),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    project_id = sa.Column(
        sa.Integer, sa.ForeignKey("agent_board_project.id", ondelete="CASCADE"), nullable=False
    )
    task_id = sa.Column(
        sa.Integer, sa.ForeignKey("agent_board_task.id", ondelete="CASCADE"), nullable=False
    )
    session_id = sa.Column(sa.Text, nullable=False, server_default="")
    source_id = sa.Column(sa.Text, nullable=False, server_default="")
    kind = sa.Column(sa.Text, nullable=False, server_default="")
    description = sa.Column(sa.Text, nullable=False, server_default="")
    err_msg = sa.Column(sa.Text, nullable=False, server_default="")
    actor = sa.Column(sa.Text, nullable=False, server_default="agent")  # 历史 ALTER 补列
    payload_json = sa.Column(sa.Text, nullable=False, server_default="")
    created_at = sa.Column(sa.Text, nullable=False)


# ---------------------------------------------------------------------------
# software_factory/store.py :: SoftwareFactoryStore（v1，工作包 03）
# ---------------------------------------------------------------------------


class SoftwareFactorySoftware(Base):
    __tablename__ = "software_factory_software"
    __table_args__ = (
        sa.Index(
            "idx_software_factory_software_user_created", "user_id", "created_at"
        ),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    user_id = sa.Column(sa.Text, nullable=False)
    name = sa.Column(sa.Text, nullable=False)
    description = sa.Column(sa.Text, nullable=False, server_default="")
    issue_session_id = sa.Column(sa.Text, nullable=True)  # 历史 ALTER 补列
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class SoftwareFactorySharedFile(Base):
    __tablename__ = "software_factory_shared_file"
    __table_args__ = (
        sa.UniqueConstraint(
            "software_id",
            "module_key",
            "file_path",
            name="idx_software_factory_shared_unique",
        ),
        sa.Index(
            "idx_software_factory_shared_updated", "software_id", "updated_at"
        ),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    software_id = sa.Column(
        sa.Integer,
        sa.ForeignKey("software_factory_software.id", ondelete="CASCADE"),
        nullable=False,
    )
    module_key = sa.Column(sa.Text, nullable=False)
    module_name = sa.Column(sa.Text, nullable=False)
    session_id = sa.Column(sa.Text, nullable=False)
    file_path = sa.Column(sa.Text, nullable=False)
    file_name = sa.Column(sa.Text, nullable=False)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class SoftwareFactoryTopic(Base):
    __tablename__ = "software_factory_topic"
    __table_args__ = (
        # UniqueConstraint（非仅 Index）：PG 的复合 FK（见 SoftwareFactoryTopicModule）
        # 要求被引用列存在 UNIQUE/PK 约束，普通索引不满足。
        sa.UniqueConstraint(
            "software_id", "topic_key", name="idx_software_factory_topic_unique"
        ),
        sa.Index(
            "idx_software_factory_topic_order", "software_id", "order_index", "id"
        ),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    software_id = sa.Column(
        sa.Integer,
        sa.ForeignKey("software_factory_software.id", ondelete="CASCADE"),
        nullable=False,
    )
    topic_key = sa.Column(sa.Text, nullable=False)
    title = sa.Column(sa.Text, nullable=False)
    description = sa.Column(sa.Text, nullable=False, server_default="")  # 历史 ALTER 补列
    order_index = sa.Column(sa.Integer, nullable=False, server_default=sa.text("0"))
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class SoftwareFactoryTopicModule(Base):
    __tablename__ = "software_factory_topic_module"
    __table_args__ = (
        sa.ForeignKeyConstraint(
            ["software_id", "topic_key"],
            ["software_factory_topic.software_id", "software_factory_topic.topic_key"],
            ondelete="CASCADE",
        ),
        sa.Index(
            "idx_software_factory_topic_module_order",
            "software_id",
            "topic_key",
            "order_index",
        ),
    )

    # 复合主键：SQLite 侧存量库经历过一次整表重建迁移（加 sub_key 列），本模型
    # 直接按迁移后的终态声明（software.py:115-159 的 _new 表重建逻辑只在
    # SQLite legacy 分支保留，见 01 §4）。
    software_id = sa.Column(sa.Integer, primary_key=True)
    topic_key = sa.Column(sa.Text, primary_key=True)
    module_key = sa.Column(sa.Text, primary_key=True)
    sub_key = sa.Column(sa.Text, primary_key=True, server_default="default")
    module_name = sa.Column(sa.Text, nullable=False)
    required = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    enabled = sa.Column(sa.Boolean, nullable=False, server_default=sa.true())
    order_index = sa.Column(sa.Integer, nullable=False, server_default=sa.text("0"))
    session_id = sa.Column(sa.Text, nullable=True)
    label = sa.Column(sa.Text, nullable=False, server_default="")
    opt = sa.Column(sa.Text, nullable=False, server_default="{}")  # JSON-as-text
    assignee_name = sa.Column(sa.Text, nullable=True)
    assignee_type = sa.Column(sa.Text, nullable=True)
    timeline_json = sa.Column(sa.Text, nullable=False, server_default="[]")
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


# ---------------------------------------------------------------------------
# software_factory_v2/store.py :: FactoryV2Store（工作包 03）
# ---------------------------------------------------------------------------


class FactoryV2Project(Base):
    __tablename__ = "software_factory_v2_project"
    __table_args__ = (sa.Index("idx_sfv2_project_user_created", "user_id", "created_at"),)

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    user_id = sa.Column(sa.Text, nullable=False)
    name = sa.Column(sa.Text, nullable=False)
    description = sa.Column(sa.Text, nullable=False, server_default="")
    dir_path = sa.Column(sa.Text, nullable=False, server_default="")
    create_mode = sa.Column(sa.Text, nullable=False, server_default="blank")
    gitea_repo = sa.Column(sa.Text, nullable=False, server_default="")
    status = sa.Column(sa.Text, nullable=False, server_default="pending")
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class FactoryV2Session(Base):
    __tablename__ = "software_factory_v2_session"
    __table_args__ = (
        sa.Index("idx_sfv2_session_project", "project_id", "created_at"),
        sa.UniqueConstraint("session_id", name="idx_sfv2_session_sid"),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    project_id = sa.Column(
        sa.Integer,
        sa.ForeignKey("software_factory_v2_project.id", ondelete="CASCADE"),
        nullable=False,
    )
    session_id = sa.Column(sa.Text, nullable=False)
    session_type = sa.Column(sa.Text, nullable=False, server_default="")
    label = sa.Column(sa.Text, nullable=False, server_default="")
    solution_id = sa.Column(sa.Text, nullable=False, server_default="")
    biz_role_id = sa.Column(sa.Text, nullable=False, server_default="")
    created_at = sa.Column(sa.Text, nullable=False)


class FactoryV2AgentConfig(Base):
    __tablename__ = "software_factory_v2_agent_config"
    __table_args__ = (
        sa.UniqueConstraint("project_id", "agent_key", name="idx_sfv2_agent_config_project_key"),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    project_id = sa.Column(
        sa.Integer,
        sa.ForeignKey("software_factory_v2_project.id", ondelete="CASCADE"),
        nullable=False,
    )
    agent_key = sa.Column(sa.Text, nullable=False)
    alias = sa.Column(sa.Text, nullable=False, server_default="")
    solution_id = sa.Column(sa.Text, nullable=False, server_default="")
    biz_role_id = sa.Column(sa.Text, nullable=False, server_default="")
    sort_order = sa.Column(sa.Integer, nullable=False, server_default=sa.text("0"))
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class FactoryV2Task(Base):
    __tablename__ = "software_factory_v2_task"
    __table_args__ = (
        sa.Index("idx_sfv2_task_project_status", "project_id", "status", "created_at"),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    project_id = sa.Column(
        sa.Integer,
        sa.ForeignKey("software_factory_v2_project.id", ondelete="CASCADE"),
        nullable=False,
    )
    title = sa.Column(sa.Text, nullable=False, server_default="")
    description = sa.Column(sa.Text, nullable=False, server_default="")  # 历史 ALTER 补列
    status = sa.Column(sa.Text, nullable=False, server_default="unassigned")
    assignee_type = sa.Column(sa.Text, nullable=False, server_default="user")
    assignee_name = sa.Column(sa.Text, nullable=False, server_default="")
    agent_config_id = sa.Column(
        sa.Integer,
        sa.ForeignKey("software_factory_v2_agent_config.id", ondelete="SET NULL"),
        nullable=True,
    )
    session_id = sa.Column(sa.Text, nullable=True)
    solution_id = sa.Column(sa.Text, nullable=True)
    biz_role_id = sa.Column(sa.Text, nullable=True)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


# ---------------------------------------------------------------------------
# services/sandbox_port_pool.py :: SandboxPortPool（工作包 04）
#
# 用户已拍板：进 PG，加 host_id 分区列（端口是宿主机本机资源，多实例部署时
# 按 host_id 隔离；单机部署 host_id 恒定，等价于原语义）。SQLite 存量库无
# host_id 列，主键不变（单机语义等价），仅补列+回填（01 §2 例外条款）。
# ---------------------------------------------------------------------------


class SandboxPortPoolRow(Base):
    __tablename__ = "sandbox_port_pool"
    __table_args__ = (
        sa.Index("idx_sandbox_port_session", "host_id", "session_id"),
        sa.Index("idx_sandbox_port_user", "host_id", "user_id"),
        sa.Index("idx_sandbox_port_lease", "host_id", "lease_session_id"),
    )

    host_id = sa.Column(sa.Text, primary_key=True)
    host_port = sa.Column(sa.Integer, primary_key=True)
    session_id = sa.Column(sa.Text, nullable=True)
    user_id = sa.Column(sa.Text, nullable=True)
    lease_session_id = sa.Column(sa.Text, nullable=True)
    container_port = sa.Column(sa.Integer, nullable=True)
    allocated_at = sa.Column(sa.Float, nullable=True)
    released_at = sa.Column(sa.Float, nullable=True)


class SandboxPortChangeNotification(Base):
    __tablename__ = "sandbox_port_change_notifications"

    host_id = sa.Column(sa.Text, primary_key=True)
    session_id = sa.Column(sa.Text, primary_key=True)
    old_ports = sa.Column(sa.Text, nullable=False)  # JSON-as-text
    created_at = sa.Column(sa.Float, nullable=False)

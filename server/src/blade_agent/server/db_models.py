"""server 平台数据的 ORM 模型——平台表的唯一 schema 来源。

覆盖范围见 docs/specs/260709-server-pg-migration/00-总体计划.md §3:
auth(UserDB)7 张 + api_keys 共表 + scheduled_tasks 2 张 + prod_solution 3 张 +
workspace_assistant 1 张 + multica 1 张。host 侧 27 张表的模型见
``blade_agent.host.db_models``（docs/specs/260710-host-pg-migration/）——
两者共用同一个 ``Base``/metadata、同一条 Alembic 版本链。

只用可移植列类型:Text/Integer/Boolean/TIMESTAMP。时间戳除 user_preferences/
user_env_bucket 的 updated_at 外一律 Text(应用层 ISO 字符串写入,见各 store)。
"""

from __future__ import annotations

import sqlalchemy as sa
from sqlalchemy.orm import Mapped, mapped_column

from blade_agent.host.db_models import Base


class AuthUser(Base):
    __tablename__ = "users"

    id = sa.Column(sa.Text, primary_key=True)
    username = sa.Column(sa.Text, nullable=False, unique=True)
    password_hash = sa.Column(sa.Text, nullable=False, server_default="")
    created_at = sa.Column(sa.Text, nullable=False)
    avatar_url = sa.Column(sa.Text, nullable=True)
    display_name = sa.Column(sa.Text, nullable=True)
    org_id = sa.Column(sa.Text, nullable=True)


class DaemonInstanceRow(Base):
    __tablename__ = "daemon_instances"
    __table_args__ = (
        sa.Index("idx_daemon_instances_user", "user_id"),
        sa.UniqueConstraint("user_id", "machine_id", name="uq_daemon_user_machine"),
    )

    id = sa.Column(sa.Text, primary_key=True)
    user_id = sa.Column(sa.Text, nullable=False)
    machine_id = sa.Column(sa.Text, nullable=False)
    label = sa.Column(sa.Text, nullable=False)
    hostname = sa.Column(sa.Text, nullable=True)
    os = sa.Column(sa.Text, nullable=True)
    arch = sa.Column(sa.Text, nullable=True)
    blade_home = sa.Column(sa.Text, nullable=True)
    workspace = sa.Column(sa.Text, nullable=True)
    allowed_paths = sa.Column(sa.Text, nullable=False, server_default='["~/"]')
    agent_runtimes = sa.Column(sa.Text, nullable=False, server_default="[]")
    daemon_version = sa.Column(sa.Text, nullable=True)
    created_at = sa.Column(sa.Text, nullable=False)
    last_seen_at = sa.Column(sa.Text, nullable=True)


class SessionComputerRow(Base):
    """会话可以操作哪些远程电脑。

    这里记录会话可操作的远程机器（1:N），不改变智能体的沙盒工作目录。
    停用写 ``enabled = False`` 而不是删行——前端勾选会来回切，软状态省掉删了再插，
    也留下"这个会话用过哪些电脑"的痕迹。
    """

    __tablename__ = "session_computers"
    __table_args__ = (
        sa.PrimaryKeyConstraint("session_id", "daemon_id", name="pk_session_computers"),
        sa.Index("idx_session_computers_session", "session_id"),
        sa.Index("idx_session_computers_user", "user_id"),
        sa.Index("idx_session_computers_daemon", "daemon_id"),
    )

    session_id = sa.Column(sa.Text, nullable=False)
    daemon_id = sa.Column(sa.Text, nullable=False)
    user_id = sa.Column(sa.Text, nullable=False)
    enabled = sa.Column(sa.Boolean, nullable=False, server_default=sa.true())
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class OAuthAccount(Base):
    __tablename__ = "oauth_accounts"
    __table_args__ = (
        sa.UniqueConstraint(
            "provider", "provider_user_id", name="uq_oauth_provider_sub"
        ),
        sa.Index("idx_oauth_accounts_user_id", "user_id"),
        sa.Index("idx_oauth_accounts_union_id", "union_id"),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    user_id = sa.Column(sa.Text, nullable=False)
    provider = sa.Column(sa.Text, nullable=False)
    provider_user_id = sa.Column(sa.Text, nullable=False)
    union_id = sa.Column(sa.Text, nullable=True)
    provider_username = sa.Column(sa.Text, nullable=True)
    avatar_url = sa.Column(sa.Text, nullable=True)
    created_at = sa.Column(sa.Text, nullable=False)


class UserPreference(Base):
    __tablename__ = "user_preferences"

    user_id = sa.Column(sa.Text, primary_key=True)
    key = sa.Column(sa.Text, primary_key=True)
    value = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.TIMESTAMP, server_default=sa.func.now())


class UserProfile(Base):
    __tablename__ = "user_profiles"

    user_id = sa.Column(sa.Text, primary_key=True)
    questionnaire_response = sa.Column(sa.Text, nullable=True)
    work_identity = sa.Column(sa.Text, nullable=True)
    primary_goal = sa.Column(sa.Text, nullable=True)
    coding_experience = sa.Column(sa.Text, nullable=True)
    result_preference = sa.Column(sa.Text, nullable=True)
    response_effort = sa.Column(
        sa.Integer,
        nullable=False,
        default=5,
        server_default=sa.text("5"),
    )
    onboarding_handled = sa.Column(
        sa.Boolean,
        nullable=False,
        default=False,
        server_default=sa.false(),
    )
    updated_at = sa.Column(
        sa.TIMESTAMP(timezone=True), nullable=False, server_default=sa.func.now()
    )


class UserEnvBucket(Base):
    __tablename__ = "user_env_bucket"

    user_id = sa.Column(sa.Text, primary_key=True)
    bucket = sa.Column(sa.Text, primary_key=True)
    env_json = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.TIMESTAMP, server_default=sa.func.now())


class UserAdmin(Base):
    __tablename__ = "user_admins"

    user_id = sa.Column(sa.Text, primary_key=True)
    source = sa.Column(sa.Text, nullable=False)
    created_at = sa.Column(sa.Text, nullable=False)


class UserBizRoleWhitelist(Base):
    __tablename__ = "user_biz_role_whitelist"

    user_id = sa.Column(sa.Text, primary_key=True)
    solution_id = sa.Column(sa.Text, primary_key=True)
    biz_role_id = sa.Column(sa.Text, primary_key=True)
    created_at = sa.Column(sa.Text, nullable=False)


class UserApiKey(Base):
    __tablename__ = "user_api_keys"
    __table_args__ = (
        sa.Index("idx_user_api_keys_user", "user_id", "revoked_at"),
        sa.Index(
            "idx_user_api_keys_hash_active",
            "key_hash",
            sqlite_where=sa.text("revoked_at IS NULL"),
            postgresql_where=sa.text("revoked_at IS NULL"),
        ),
    )

    id = sa.Column(sa.Text, primary_key=True)
    user_id = sa.Column(sa.Text, nullable=False)
    name = sa.Column(sa.Text, nullable=False)
    key_hash = sa.Column(sa.Text, nullable=False, unique=True)
    key_prefix = sa.Column(sa.Text, nullable=False)
    key_suffix = sa.Column(sa.Text, nullable=False)
    created_at = sa.Column(sa.Text, nullable=False)
    last_used_at = sa.Column(sa.Text, nullable=True)
    revoked_at = sa.Column(sa.Text, nullable=True)
    plaintext = sa.Column(sa.Text, nullable=True)
    managed = sa.Column(
        sa.Boolean,
        nullable=False,
        default=False,
        server_default=sa.false(),
    )


class SdkAuthorizationToken(Base):
    """网页 SDK 授权流程中的短时、一次性凭据。只保存明文 token 的 hash。"""

    __tablename__ = "sdk_authorization_tokens"
    __table_args__ = (
        sa.Index(
            "idx_sdk_authorization_tokens_expiry",
            "expires_at",
            "consumed_at",
        ),
    )

    token_hash = sa.Column(sa.Text, primary_key=True)
    kind = sa.Column(sa.Text, nullable=False)
    user_id = sa.Column(sa.Text, nullable=False)
    client_origin = sa.Column(sa.Text, nullable=False)
    state_hash = sa.Column(sa.Text, nullable=False)
    expires_at = sa.Column(sa.Text, nullable=False)
    consumed_at = sa.Column(sa.Text, nullable=True)
    created_at = sa.Column(sa.Text, nullable=False)


class ProdSolutionRow(Base):
    __tablename__ = "prod_solution"

    id = sa.Column(sa.Text, primary_key=True)
    name = sa.Column(sa.Text, nullable=False)
    description = sa.Column(sa.Text, nullable=True)
    status = sa.Column(sa.Text, nullable=False, server_default="draft")
    current_dag_version = sa.Column(
        sa.Integer, nullable=False, server_default=sa.text("0")
    )
    current_architecture_version = sa.Column(
        sa.Integer, nullable=False, server_default=sa.text("0")
    )
    created_by = sa.Column(sa.Text, nullable=False)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)
    session_id = sa.Column(sa.Text, nullable=True)
    ai_assist = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    flow_session_id = sa.Column(sa.Text, nullable=True)
    flow_ai_assist = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    architecture_session_id = sa.Column(sa.Text, nullable=True)
    architecture_ai_assist = sa.Column(
        sa.Boolean, nullable=False, server_default=sa.false()
    )


class ProdSolutionDag(Base):
    __tablename__ = "prod_solution_dag"
    __table_args__ = (
        sa.UniqueConstraint(
            "prod_solution_id", "version", name="uq_prod_solution_dag_version"
        ),
        sa.Index(
            "idx_prod_solution_dag_solution_version", "prod_solution_id", "version"
        ),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    prod_solution_id = sa.Column(sa.Text, nullable=False)
    version = sa.Column(sa.Integer, nullable=False)
    nodes_json = sa.Column(sa.Text, nullable=False)
    edges_json = sa.Column(sa.Text, nullable=False)
    viewport_json = sa.Column(sa.Text, nullable=True)
    change_message = sa.Column(sa.Text, nullable=True)
    change_type = sa.Column(sa.Text, nullable=False)
    rollback_from_version = sa.Column(sa.Integer, nullable=True)
    is_published = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    created_by = sa.Column(sa.Text, nullable=False)
    created_at = sa.Column(sa.Text, nullable=False)


class ProdSolutionArchitecture(Base):
    __tablename__ = "prod_solution_architecture"
    __table_args__ = (
        sa.UniqueConstraint(
            "prod_solution_id", "version", name="uq_prod_solution_architecture_version"
        ),
        sa.Index(
            "idx_prod_solution_architecture_solution_version",
            "prod_solution_id",
            "version",
        ),
    )

    id = sa.Column(sa.Integer, primary_key=True, autoincrement=True)
    prod_solution_id = sa.Column(sa.Text, nullable=False)
    version = sa.Column(sa.Integer, nullable=False)
    nodes_json = sa.Column(sa.Text, nullable=False)
    edges_json = sa.Column(sa.Text, nullable=False)
    viewport_json = sa.Column(sa.Text, nullable=True)
    change_message = sa.Column(sa.Text, nullable=True)
    change_type = sa.Column(sa.Text, nullable=False)
    rollback_from_version = sa.Column(sa.Integer, nullable=True)
    is_published = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    created_by = sa.Column(sa.Text, nullable=False)
    created_at = sa.Column(sa.Text, nullable=False)


class ProdWorkspaceAssistantSession(Base):
    __tablename__ = "prod_workspace_assistant_session"
    __table_args__ = (
        sa.Index("idx_prod_workspace_assistant_session_session", "session_id"),
    )

    user_id = sa.Column(sa.Text, primary_key=True)
    workspace_id = sa.Column(sa.Text, primary_key=True)
    biz_role_id = sa.Column(sa.Text, primary_key=True)
    session_id = sa.Column(sa.Text, nullable=False)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class MulticaUserTokenMap(Base):
    __tablename__ = "multica_user_token_map"
    __table_args__ = (
        sa.Index("idx_multica_user_token_email", "email"),
        sa.Index("idx_multica_user_token_identity", "email", "name"),
    )

    user_id = sa.Column(sa.Text, primary_key=True)
    email = sa.Column(sa.Text, nullable=False, server_default="")
    name = sa.Column(sa.Text, nullable=False, server_default="")
    token = sa.Column(sa.Text, nullable=False, server_default="")
    pat_id = sa.Column(sa.Text, nullable=False, server_default="")
    token_prefix = sa.Column(sa.Text, nullable=False, server_default="")
    token_hash = sa.Column(sa.Text, nullable=False, server_default="")
    expires_at = sa.Column(sa.Text, nullable=True)
    last_used_at = sa.Column(sa.Text, nullable=True)
    last_verified_at = sa.Column(sa.Text, nullable=True)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class SessionMessageQueueRow(Base):
    """会话消息队列的头部状态：revision 用于乐观并发，paused 冻结逐条接续。

    见 docs/specs/260910-session-message-queue/。没有行等价于 revision=0、未暂停；
    行按需在第一次变更时创建，不为每个会话预建。
    """

    __tablename__ = "session_message_queues"

    session_id = sa.Column(sa.Text, primary_key=True)
    revision = sa.Column(sa.Integer, nullable=False, server_default=sa.text("0"))
    paused = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    pause_reason = sa.Column(sa.Text, nullable=True)
    updated_at = sa.Column(sa.Text, nullable=False)


class PreparedChatRequestRow(Base):
    """Immutable receipt for SDK prepared inputs, committed with the queue item."""

    __tablename__ = "prepared_chat_requests"
    session_id = sa.Column(sa.Text, primary_key=True)
    client_request_id = sa.Column(sa.Text, primary_key=True)
    item_id = sa.Column(sa.Text, nullable=False)
    payload = sa.Column(sa.Text, nullable=False)


class QueuedChatMessageRow(Base):
    """一条等待消息。领取与消费都保留记录，只改状态——不先删行再执行。"""

    __tablename__ = "queued_chat_messages"
    __table_args__ = (
        sa.UniqueConstraint(
            "session_id", "client_request_id", name="uq_queued_chat_messages_request"
        ),
        sa.Index(
            "idx_queued_chat_messages_session", "session_id", "status", "position"
        ),
        sa.Index("idx_queued_chat_messages_status_session", "status", "session_id"),
        sa.Index("queued_chat_messages_execution", "session_id", "execution_id"),
        sa.Index("queued_chat_messages_target_run", "session_id", "target_run_id"),
    )

    id = sa.Column(sa.Text, primary_key=True)
    session_id = sa.Column(sa.Text, nullable=False)
    client_request_id = sa.Column(sa.Text, nullable=True)
    position = sa.Column(sa.Integer, nullable=False)
    content = sa.Column(sa.Text, nullable=False)
    version = sa.Column(sa.Integer, nullable=False, server_default=sa.text("1"))
    status = sa.Column(sa.Text, nullable=False)
    target_run_id = sa.Column(sa.Text, nullable=True)
    execution_id = sa.Column(sa.Text, nullable=True)
    error = sa.Column(sa.Text, nullable=True)
    input_kind = sa.Column(sa.Text, nullable=True)
    received_at = sa.Column(sa.Text, nullable=True)
    time_zone = sa.Column(sa.Text, nullable=True)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class AdminTrendDaily(Base):
    """一天的 LLM 调用汇总，供运营中心趋势页读取。

    这是明细的派生缓存：删掉只会让下一轮对账重建，不影响任何真源数据。
    ``latency_bins`` 是稀疏的 ``{桶序号: 计数}`` JSON——分位数不可加，直方图可以按桶相加，
    于是「天 → 周/月」的合并既精确又与调用量无关。
    """

    __tablename__ = "admin_trend_daily"

    day = sa.Column(sa.Text, primary_key=True)
    calls = sa.Column(sa.Integer, nullable=False, server_default=sa.text("0"))
    errors = sa.Column(sa.Integer, nullable=False, server_default=sa.text("0"))
    latency_bins = sa.Column(sa.Text, nullable=False, server_default="{}")
    built_at = sa.Column(sa.Text, nullable=False)


class AdminTrendDailyUser(Base):
    """某天发起过 LLM 调用的用户集合——周/月的活跃用户是并集去重，日计数不可相加。"""

    __tablename__ = "admin_trend_daily_user"
    __table_args__ = (sa.Index("idx_admin_trend_daily_user_user", "user_id"),)

    day = sa.Column(sa.Text, primary_key=True)
    user_id = sa.Column(sa.Text, primary_key=True)


class PluginConfigurationRow(Base):
    """Schema metadata only; Go owns configuration reads and writes."""

    __tablename__ = "plugin_configuration"
    __table_args__ = (sa.CheckConstraint("scope IN ('global', 'personal')"),)

    org_id = sa.Column(sa.Text, primary_key=True)
    owner_id = sa.Column(sa.Text, primary_key=True)
    plugin_id = sa.Column(sa.Text, primary_key=True)
    scope = sa.Column(sa.Text, primary_key=True)
    ciphertext = sa.Column(sa.Text, nullable=False)
    revision = sa.Column(sa.BigInteger, nullable=False)
    status = sa.Column(sa.Text, nullable=False)


class ConnectorRuleSettingRow(Base):
    """User overrides only; Go owns rule evaluation and writes."""

    __tablename__ = "connector_rule_setting"
    __table_args__ = (sa.CheckConstraint("value IN ('allow', 'ask', 'off')"),)

    org_id = sa.Column(sa.Text, primary_key=True)
    owner_id = sa.Column(sa.Text, primary_key=True)
    connector_id = sa.Column(sa.Text, primary_key=True)
    group_id = sa.Column(sa.Text, primary_key=True)
    value = sa.Column(sa.Text, nullable=False)


class ConnectorConnectionRow(Base):
    """One account connection per user and connector; Go owns the values."""

    __tablename__ = "connector_connection"

    owner_id = sa.Column(sa.Text, primary_key=True)
    connector_id = sa.Column(sa.Text, primary_key=True)
    org_id = sa.Column(sa.Text, nullable=False)
    package_digest = sa.Column(sa.Text, nullable=False)
    config_revision = sa.Column(sa.BigInteger, nullable=False)
    revision = sa.Column(sa.BigInteger, nullable=False)
    status = sa.Column(sa.Text, nullable=False)
    state_ciphertext = sa.Column(sa.Text, nullable=False)
    account_label = sa.Column(sa.Text, nullable=False)
    verified_at = sa.Column(sa.Text, nullable=False)


class ScheduledTaskRow(Base):
    __tablename__ = "scheduled_tasks"
    __table_args__ = (
        sa.Index("idx_scheduled_tasks_user", "user_id"),
        sa.Index("idx_scheduled_tasks_due", "enabled", "next_run_at"),  # 调度热路径
    )

    id = sa.Column(sa.Text, primary_key=True)  # 应用生成 uuid4 hex,无自增
    user_id = sa.Column(sa.Text, nullable=False)
    title = sa.Column(sa.Text, nullable=False)
    prompt = sa.Column(sa.Text, nullable=False)
    script = sa.Column(
        sa.Text, nullable=True
    )  # NULL wakes the agent directly, without a script check.
    description = sa.Column(sa.Text, nullable=False, server_default="")
    workdir = sa.Column(sa.Text, nullable=False, server_default="/root")
    binding_json = sa.Column(sa.Text, nullable=True)
    deleted = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    cron = sa.Column(sa.Text, nullable=False)
    timezone = sa.Column(sa.Text, nullable=False)
    enabled = sa.Column(sa.Boolean, nullable=False)
    expires_at = sa.Column(sa.Text, nullable=True)
    skip_confirmations = sa.Column(sa.Boolean, nullable=False)
    model = sa.Column(sa.Text, nullable=True)
    next_run_at = sa.Column(sa.Text, nullable=True)
    last_run_at = sa.Column(sa.Text, nullable=True)
    created_at = sa.Column(sa.Text, nullable=False)
    updated_at = sa.Column(sa.Text, nullable=False)


class ScheduledTaskRunRow(Base):
    __tablename__ = "scheduled_task_runs"
    __table_args__ = (
        sa.Index("idx_scheduled_task_runs_task", "task_id"),
        sa.Index("idx_scheduled_task_runs_user", "user_id"),
    )

    id = sa.Column(sa.Text, primary_key=True)
    task_id = sa.Column(
        sa.Text, sa.ForeignKey("scheduled_tasks.id", ondelete="CASCADE"), nullable=False
    )
    user_id = sa.Column(sa.Text, nullable=False)
    session_id = sa.Column(sa.Text, nullable=True)
    script_output = sa.Column(sa.Text, nullable=False, server_default="")
    exit_code = sa.Column(sa.Integer, nullable=True)
    script_error = sa.Column(sa.Text, nullable=True)
    awakened = sa.Column(sa.Boolean, nullable=False, server_default=sa.false())
    status = sa.Column(sa.Text, nullable=False)
    error = sa.Column(sa.Text, nullable=True)
    triggered_at = sa.Column(sa.Text, nullable=False)
    finished_at = sa.Column(sa.Text, nullable=True)


class ActionOriginRow(Base):
    __tablename__ = "action_origins"
    owner_id = sa.Column(sa.Text, primary_key=True)
    id = sa.Column(sa.Text, primary_key=True)
    payload = sa.Column(sa.Text, nullable=False)


class InputOriginBindingRow(Base):
    __tablename__ = "input_origin_bindings"
    owner_id = sa.Column(sa.Text, primary_key=True)
    session_id = sa.Column(sa.Text, primary_key=True)
    request_id = sa.Column(sa.Text, primary_key=True)
    origin_ids = sa.Column(sa.Text, nullable=False)
    item_id = sa.Column(sa.Text, nullable=False, server_default="")


class ActionOwnerLockRow(Base):
    __tablename__ = "action_owner_locks"
    owner_id = sa.Column(sa.Text, primary_key=True)


class FallbackEmailIdentityRow(Base):
    """Go-owned stable platform sender identity."""

    __tablename__ = "fallback_email_identity"
    owner_id = sa.Column(sa.Text, primary_key=True)
    address = sa.Column(sa.Text, nullable=False, unique=True)


class FallbackEmailDeliveryRow(Base):
    """Go owns encrypted frozen payloads and idempotent provider receipts."""

    __tablename__ = "fallback_email_delivery"
    owner_id = sa.Column(sa.Text, primary_key=True)
    request_id = sa.Column(sa.Text, primary_key=True)
    digest = sa.Column(sa.Text, nullable=False)
    payload = sa.Column(sa.Text, nullable=False)
    created_at = sa.Column(sa.BigInteger, nullable=False)
    provider_id = sa.Column(sa.Text)
    status = sa.Column(sa.Text, nullable=False)


class PersonalModelRow(Base):
    __tablename__ = "personal_models"

    user_id = sa.Column(sa.Text, primary_key=True)
    id = sa.Column(sa.Text, primary_key=True)
    base_url = sa.Column(sa.Text, nullable=False)
    model = sa.Column(sa.Text, nullable=False)
    encrypted_key = sa.Column(sa.LargeBinary, nullable=False)
    context_window = sa.Column(sa.Integer, nullable=False, server_default="8192")


class FeedbackThreadRow(Base):
    """一条用户反馈：用户与管理员围绕同一主题的往来。

    反馈是平台客服记录，不进入智能体会话，也不占用沙盒。读权限只有两类：
    反馈本人，以及通过 ``resolve_admin`` 判定的管理员。未读计数按"读的人"
    各自维护，用户看自己的 ``unread_for_user``，管理员看 ``unread_for_admin``。
    """

    __tablename__ = "feedback_thread"
    __table_args__ = (
        sa.Index("idx_feedback_thread_user", "user_id", "created_at"),
        sa.Index("idx_feedback_thread_admin", "status", "last_message_at"),
    )

    id: Mapped[str] = mapped_column(sa.Text, primary_key=True)
    user_id: Mapped[str] = mapped_column(sa.Text, nullable=False)
    user_name: Mapped[str] = mapped_column(sa.Text, nullable=False, server_default="")
    title: Mapped[str] = mapped_column(sa.Text, nullable=False)
    status: Mapped[str] = mapped_column(sa.Text, nullable=False, server_default="open")
    message_count: Mapped[int] = mapped_column(
        sa.Integer, nullable=False, server_default=sa.text("0")
    )
    unread_for_user: Mapped[int] = mapped_column(
        sa.Integer, nullable=False, server_default=sa.text("0")
    )
    unread_for_admin: Mapped[int] = mapped_column(
        sa.Integer, nullable=False, server_default=sa.text("0")
    )
    created_at: Mapped[str] = mapped_column(sa.Text, nullable=False)
    last_message_at: Mapped[str] = mapped_column(sa.Text, nullable=False)
    updated_at: Mapped[str] = mapped_column(sa.Text, nullable=False)
    # 用户填的问题页面地址（选填）。空串和 NULL 都表示没填。
    page_url: Mapped[str | None] = mapped_column(sa.Text, nullable=True)
    kind: Mapped[str | None] = mapped_column(sa.Text, nullable=True)
    session_id: Mapped[str | None] = mapped_column(sa.Text, nullable=True)
    session_cutoff_at: Mapped[str | None] = mapped_column(sa.Text, nullable=True)


class FeedbackMessageRow(Base):
    """反馈线程里的一条消息。``author_role`` 只有 user / admin 两种取值。"""

    __tablename__ = "feedback_message"
    __table_args__ = (
        sa.Index("idx_feedback_message_thread", "thread_id", "created_at"),
    )

    id: Mapped[str] = mapped_column(sa.Text, primary_key=True)
    thread_id: Mapped[str] = mapped_column(
        sa.Text,
        sa.ForeignKey("feedback_thread.id", ondelete="CASCADE"),
        nullable=False,
    )
    author_id: Mapped[str] = mapped_column(sa.Text, nullable=False)
    author_name: Mapped[str] = mapped_column(sa.Text, nullable=False, server_default="")
    author_role: Mapped[str] = mapped_column(sa.Text, nullable=False)
    body: Mapped[str] = mapped_column(sa.Text, nullable=False, server_default="")
    created_at: Mapped[str] = mapped_column(sa.Text, nullable=False)


class FeedbackAttachmentRow(Base):
    """反馈里的图片。文件落在数据目录下，这里只记元数据和相对存储键。"""

    __tablename__ = "feedback_attachment"
    __table_args__ = (sa.Index("idx_feedback_attachment_message", "message_id"),)

    id: Mapped[str] = mapped_column(sa.Text, primary_key=True)
    thread_id: Mapped[str] = mapped_column(
        sa.Text,
        sa.ForeignKey("feedback_thread.id", ondelete="CASCADE"),
        nullable=False,
    )
    message_id: Mapped[str] = mapped_column(
        sa.Text,
        sa.ForeignKey("feedback_message.id", ondelete="CASCADE"),
        nullable=False,
    )
    filename: Mapped[str] = mapped_column(sa.Text, nullable=False)
    mime: Mapped[str] = mapped_column(sa.Text, nullable=False)
    size: Mapped[int] = mapped_column(sa.Integer, nullable=False)
    storage_key: Mapped[str] = mapped_column(sa.Text, nullable=False)
    created_at: Mapped[str] = mapped_column(sa.Text, nullable=False)


class FeedbackWebhookRow(Base):
    """管理员配置的反馈推送地址，一条记录一个接收方。

    地址本身是接收端（例如 PA 的 ``/api/push/{token}``）签发的带密钥 URL，
    等同于凭据，因此只有管理员接口能读写。
    """

    __tablename__ = "feedback_webhook"

    id: Mapped[str] = mapped_column(sa.Text, primary_key=True)
    label: Mapped[str] = mapped_column(sa.Text, nullable=False, server_default="")
    url: Mapped[str] = mapped_column(sa.Text, nullable=False)
    enabled: Mapped[bool] = mapped_column(
        sa.Boolean, nullable=False, server_default=sa.true()
    )
    created_at: Mapped[str] = mapped_column(sa.Text, nullable=False)
    updated_at: Mapped[str] = mapped_column(sa.Text, nullable=False)
    last_sent_at: Mapped[str | None] = mapped_column(sa.Text, nullable=True)
    last_error: Mapped[str | None] = mapped_column(sa.Text, nullable=True)

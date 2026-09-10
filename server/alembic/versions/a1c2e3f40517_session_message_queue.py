"""Session message queue: durable queued messages + per-session queue head.

Replaces ``pending_chat_messages`` (a status-less FIFO that could not express
ordering, pause or delivery confirmation). Legacy rows are carried over as
ordinary queued messages and their sessions start paused, so an upgrade never
silently re-runs a prompt that may already have been consumed.
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "a1c2e3f40517"
down_revision = "d9e0f1a2b3c4"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "session_message_queues",
        sa.Column("session_id", sa.Text(), nullable=False),
        sa.Column(
            "revision", sa.Integer(), nullable=False, server_default=sa.text("0")
        ),
        sa.Column("paused", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("pause_reason", sa.Text(), nullable=True),
        sa.Column("updated_at", sa.Text(), nullable=False),
        sa.PrimaryKeyConstraint("session_id"),
    )
    op.create_table(
        "queued_chat_messages",
        sa.Column("id", sa.Text(), nullable=False),
        sa.Column("session_id", sa.Text(), nullable=False),
        sa.Column("client_request_id", sa.Text(), nullable=True),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("content", sa.Text(), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False, server_default=sa.text("1")),
        sa.Column("status", sa.Text(), nullable=False),
        sa.Column("target_run_id", sa.Text(), nullable=True),
        sa.Column("execution_id", sa.Text(), nullable=True),
        sa.Column("error", sa.Text(), nullable=True),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.Text(), nullable=False),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "session_id",
            "client_request_id",
            name="uq_queued_chat_messages_request",
        ),
    )
    op.create_index(
        "idx_queued_chat_messages_session",
        "queued_chat_messages",
        ["session_id", "status", "position"],
    )

    connection = op.get_bind()
    legacy = sa.table(
        "pending_chat_messages",
        sa.column("id", sa.Integer()),
        sa.column("session_id", sa.Text()),
        sa.column("message", sa.Text()),
        sa.column("created_at", sa.Text()),
    )
    rows = connection.execute(
        sa.select(
            legacy.c.id, legacy.c.session_id, legacy.c.message, legacy.c.created_at
        ).order_by(legacy.c.id.asc())
    ).all()
    if rows:
        queues = sa.table(
            "session_message_queues",
            sa.column("session_id", sa.Text()),
            sa.column("revision", sa.Integer()),
            sa.column("paused", sa.Boolean()),
            sa.column("pause_reason", sa.Text()),
            sa.column("updated_at", sa.Text()),
        )
        messages = sa.table(
            "queued_chat_messages",
            sa.column("id", sa.Text()),
            sa.column("session_id", sa.Text()),
            sa.column("client_request_id", sa.Text()),
            sa.column("position", sa.Integer()),
            sa.column("content", sa.Text()),
            sa.column("version", sa.Integer()),
            sa.column("status", sa.Text()),
            sa.column("target_run_id", sa.Text()),
            sa.column("execution_id", sa.Text()),
            sa.column("error", sa.Text()),
            sa.column("created_at", sa.Text()),
            sa.column("updated_at", sa.Text()),
        )
        positions: dict[str, int] = {}
        for row in rows:
            session_id = str(row.session_id)
            position = positions.get(session_id, 0)
            positions[session_id] = position + 1
            connection.execute(
                messages.insert().values(
                    id=f"qm_legacy_{int(row.id)}",
                    session_id=session_id,
                    client_request_id=None,
                    position=position,
                    content=str(row.message),
                    version=1,
                    status="pending",
                    target_run_id=None,
                    execution_id=None,
                    error=None,
                    created_at=str(row.created_at),
                    updated_at=str(row.created_at),
                )
            )
        for session_id in positions:
            connection.execute(
                queues.insert().values(
                    session_id=session_id,
                    revision=1,
                    paused=True,
                    pause_reason="server_restart",
                    updated_at=rows[-1].created_at,
                )
            )
    op.drop_index(
        "idx_pending_chat_messages_session", table_name="pending_chat_messages"
    )
    op.drop_table("pending_chat_messages")


def downgrade() -> None:
    op.create_table(
        "pending_chat_messages",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("session_id", sa.Text(), nullable=False),
        sa.Column("message", sa.Text(), nullable=False),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "idx_pending_chat_messages_session",
        "pending_chat_messages",
        ["session_id", "id"],
    )
    op.drop_index("idx_queued_chat_messages_session", table_name="queued_chat_messages")
    op.drop_table("queued_chat_messages")
    op.drop_table("session_message_queues")

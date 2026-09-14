"""Where each cooperative room has live subscribers.

Room events broadcast through Socket.IO's in-process rooms, so a room whose
members were spread across several uvicorn workers only reached the members
that happened to share a worker with the sender. This table records which
worker holds a subscriber for a room, letting the sender forward the event to
the others.

See ``docs/specs/260913-cross-worker-room-fanout/design.md``.

A user may hold several tabs on several workers, so one ``(room_id, user_id)``
can have several rows — one per worker. ``heartbeat_at`` bounds how long a
crashed worker's row can keep receiving events.
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "a9b8c7d6e5f4"
down_revision = "f1a2b3c4d5e6"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "room_subscriptions",
        sa.Column("room_id", sa.Text(), primary_key=True),
        sa.Column("user_id", sa.Text(), primary_key=True),
        sa.Column("service_url", sa.Text(), primary_key=True),
        sa.Column("heartbeat_at", sa.Text(), nullable=False),
        sa.Column("created_at", sa.Text(), nullable=False),
    )
    op.create_index("idx_room_subscriptions_room", "room_subscriptions", ["room_id"])
    op.create_index(
        "idx_room_subscriptions_heartbeat", "room_subscriptions", ["heartbeat_at"]
    )


def downgrade() -> None:
    op.drop_index("idx_room_subscriptions_heartbeat", table_name="room_subscriptions")
    op.drop_index("idx_room_subscriptions_room", table_name="room_subscriptions")
    op.drop_table("room_subscriptions")

"""drop the service name from App Dev port leases

端口归属改由沙盒里实际运行的进程决定，服务名不再是平台概念。原来的名字迁进
last_command，这样升级后端口现状上仍然说得出这个端口以前跑的是什么。

Revision ID: c4d5e6f7a8b9
Revises: b3c4d5e6f7a8
"""

from __future__ import annotations

from datetime import datetime, timezone

import sqlalchemy as sa
from alembic import op

revision = "c4d5e6f7a8b9"
down_revision: str | None = "b3c4d5e6f7a8"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # 不写 `service_name <> ''`：达梦按 Oracle 语义把空串当 NULL，那个条件会恒为
    # UNKNOWN，一行都匹配不到，服务名就全丢了还不报错。空串照搬过去也无害。
    op.execute(
        sa.text(
            "UPDATE app_dev_port_lease SET last_command = service_name "
            "WHERE last_command IS NULL"
        )
    )
    # 存量租约的 last_active_at 是空的，判定「上次见它还活着」时会回退到
    # acquired_at——那可能是几周前。升级换镜像会重启沙盒、停掉所有服务，
    # 于是升级后第一次申请端口就会把这个用户其它应用的端口全部收走。
    # 回填成当前时间，让存量租约和平时一样有一个完整的空闲判定周期。
    op.execute(
        sa.text(
            "UPDATE app_dev_port_lease SET last_active_at = :now "
            "WHERE last_active_at IS NULL"
        ).bindparams(now=datetime.now(timezone.utc).isoformat())
    )
    with op.batch_alter_table("app_dev_port_lease") as batch:
        batch.drop_constraint("uq_app_dev_port_lease_service", type_="unique")
        batch.drop_column("service_name")


def downgrade() -> None:
    with op.batch_alter_table("app_dev_port_lease") as batch:
        batch.add_column(
            sa.Column(
                "service_name",
                sa.Text(),
                nullable=False,
                server_default="",
            )
        )
    # 一个应用现在可以持有多个端口，全填空串会撞上按 service_name 建的唯一约束，
    # 降级就卡在「列已加、约束没建」的半途。用端口号拼出一个必定唯一的名字。
    op.execute(
        sa.text(
            "UPDATE app_dev_port_lease "
            "SET service_name = 'port-' || CAST(host_port AS VARCHAR(16))"
        )
    )
    with op.batch_alter_table("app_dev_port_lease") as batch:
        batch.create_unique_constraint(
            "uq_app_dev_port_lease_service",
            ["host_id", "scope_kind", "scope_id", "runtime_user_id", "service_name"],
        )

"""Add the gateway's rebuildable session history projection."""

from alembic import op

revision = "e74c92b1a603"
down_revision = "8b0e2d7c4a16"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Legacy SQLite bootstrap may have created current metadata before upgrading.
    op.execute("""
        CREATE TABLE IF NOT EXISTS session_history_projection (
            session_id TEXT NOT NULL,
            parse_version INTEGER NOT NULL,
            file_identity TEXT NOT NULL,
            file_size BIGINT NOT NULL,
            file_mtime_ns BIGINT NOT NULL,
            file_ctime_ns BIGINT NOT NULL,
            valid_prefix_offset BIGINT NOT NULL,
            valid_prefix_line BIGINT NOT NULL,
            prefix_head_sha256 TEXT NOT NULL,
            prefix_tail_sha256 TEXT NOT NULL,
            last_log_seq TEXT NOT NULL,
            epoch TEXT NOT NULL,
            import_boundary_log_seq TEXT NOT NULL,
            active_branch_tip TEXT NOT NULL DEFAULT '',
            active_plan_entry_id TEXT NOT NULL DEFAULT '',
            active_plan_offset BIGINT NOT NULL DEFAULT -1,
            active_plan_line BIGINT NOT NULL DEFAULT 0,
            active_plan_len INTEGER NOT NULL DEFAULT 0,
            active_plan_json TEXT,
            message_error TEXT NOT NULL DEFAULT '',
            message_tip TEXT NOT NULL DEFAULT '',
            partial_tail INTEGER NOT NULL DEFAULT 0,
            strict_error TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL,
            state_revision BIGINT NOT NULL DEFAULT 1,
            PRIMARY KEY (session_id),
            FOREIGN KEY (session_id) REFERENCES sessions (id) ON DELETE CASCADE
        )
    """)
    op.execute("""
        CREATE TABLE IF NOT EXISTS session_request_evidence (
            session_id TEXT NOT NULL,
            client_request_id TEXT NOT NULL,
            evidence_json TEXT NOT NULL,
            PRIMARY KEY (session_id, client_request_id),
            FOREIGN KEY (session_id) REFERENCES session_history_projection (session_id) ON DELETE CASCADE
        )
    """)
    op.execute("""
        CREATE TABLE IF NOT EXISTS session_history_query_refs (
            session_id TEXT NOT NULL,
            ref_kind TEXT NOT NULL,
            ref_key TEXT NOT NULL,
            line_seq BIGINT NOT NULL,
            byte_offset BIGINT NOT NULL,
            byte_len INTEGER NOT NULL,
            is_recovery INTEGER NOT NULL DEFAULT 0,
            response_group INTEGER NOT NULL,
            response_order BIGINT NOT NULL,
            run_id TEXT NOT NULL,
            input_run_id TEXT NOT NULL,
            is_answer INTEGER NOT NULL,
            links_answers INTEGER NOT NULL,
            PRIMARY KEY (session_id, ref_kind, ref_key, line_seq),
            FOREIGN KEY (session_id) REFERENCES session_history_projection (session_id) ON DELETE CASCADE
        )
    """)


def downgrade() -> None:
    op.drop_table("session_history_query_refs")
    op.drop_table("session_request_evidence")
    op.drop_table("session_history_projection")

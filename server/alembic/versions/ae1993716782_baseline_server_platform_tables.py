"""baseline server platform tables

Revision ID: ae1993716782
Revises:
Create Date: 2026-07-09 15:53:57.277920
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = 'ae1993716782'
down_revision: Union[str, None] = None
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table('multica_user_token_map',
    sa.Column('user_id', sa.Text(), nullable=False),
    sa.Column('email', sa.Text(), server_default='', nullable=False),
    sa.Column('name', sa.Text(), server_default='', nullable=False),
    sa.Column('token', sa.Text(), server_default='', nullable=False),
    sa.Column('pat_id', sa.Text(), server_default='', nullable=False),
    sa.Column('token_prefix', sa.Text(), server_default='', nullable=False),
    sa.Column('token_hash', sa.Text(), server_default='', nullable=False),
    sa.Column('expires_at', sa.Text(), nullable=True),
    sa.Column('last_used_at', sa.Text(), nullable=True),
    sa.Column('last_verified_at', sa.Text(), nullable=True),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.Column('updated_at', sa.Text(), nullable=False),
    sa.PrimaryKeyConstraint('user_id')
    )
    op.create_index('idx_multica_user_token_email', 'multica_user_token_map', ['email'], unique=False)
    op.create_index('idx_multica_user_token_identity', 'multica_user_token_map', ['email', 'name'], unique=False)
    op.create_table('oauth_accounts',
    sa.Column('id', sa.Integer(), autoincrement=True, nullable=False),
    sa.Column('user_id', sa.Text(), nullable=False),
    sa.Column('provider', sa.Text(), nullable=False),
    sa.Column('provider_user_id', sa.Text(), nullable=False),
    sa.Column('union_id', sa.Text(), nullable=True),
    sa.Column('provider_username', sa.Text(), nullable=True),
    sa.Column('avatar_url', sa.Text(), nullable=True),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.PrimaryKeyConstraint('id'),
    sa.UniqueConstraint('provider', 'provider_user_id', name='uq_oauth_provider_sub')
    )
    op.create_index('idx_oauth_accounts_union_id', 'oauth_accounts', ['union_id'], unique=False)
    op.create_index('idx_oauth_accounts_user_id', 'oauth_accounts', ['user_id'], unique=False)
    op.create_table('prod_solution',
    sa.Column('id', sa.Text(), nullable=False),
    sa.Column('name', sa.Text(), nullable=False),
    sa.Column('description', sa.Text(), nullable=True),
    sa.Column('status', sa.Text(), server_default='draft', nullable=False),
    sa.Column('current_dag_version', sa.Integer(), server_default=sa.text('0'), nullable=False),
    sa.Column('current_architecture_version', sa.Integer(), server_default=sa.text('0'), nullable=False),
    sa.Column('created_by', sa.Text(), nullable=False),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.Column('updated_at', sa.Text(), nullable=False),
    sa.Column('session_id', sa.Text(), nullable=True),
    sa.Column('ai_assist', sa.Boolean(), server_default=sa.false(), nullable=False),
    sa.Column('flow_session_id', sa.Text(), nullable=True),
    sa.Column('flow_ai_assist', sa.Boolean(), server_default=sa.false(), nullable=False),
    sa.Column('architecture_session_id', sa.Text(), nullable=True),
    sa.Column('architecture_ai_assist', sa.Boolean(), server_default=sa.false(), nullable=False),
    sa.PrimaryKeyConstraint('id')
    )
    op.create_table('prod_solution_architecture',
    sa.Column('id', sa.Integer(), autoincrement=True, nullable=False),
    sa.Column('prod_solution_id', sa.Text(), nullable=False),
    sa.Column('version', sa.Integer(), nullable=False),
    sa.Column('nodes_json', sa.Text(), nullable=False),
    sa.Column('edges_json', sa.Text(), nullable=False),
    sa.Column('viewport_json', sa.Text(), nullable=True),
    sa.Column('change_message', sa.Text(), nullable=True),
    sa.Column('change_type', sa.Text(), nullable=False),
    sa.Column('rollback_from_version', sa.Integer(), nullable=True),
    sa.Column('is_published', sa.Boolean(), server_default=sa.false(), nullable=False),
    sa.Column('created_by', sa.Text(), nullable=False),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.PrimaryKeyConstraint('id'),
    sa.UniqueConstraint('prod_solution_id', 'version', name='uq_prod_solution_architecture_version')
    )
    op.create_index('idx_prod_solution_architecture_solution_version', 'prod_solution_architecture', ['prod_solution_id', 'version'], unique=False)
    op.create_table('prod_solution_dag',
    sa.Column('id', sa.Integer(), autoincrement=True, nullable=False),
    sa.Column('prod_solution_id', sa.Text(), nullable=False),
    sa.Column('version', sa.Integer(), nullable=False),
    sa.Column('nodes_json', sa.Text(), nullable=False),
    sa.Column('edges_json', sa.Text(), nullable=False),
    sa.Column('viewport_json', sa.Text(), nullable=True),
    sa.Column('change_message', sa.Text(), nullable=True),
    sa.Column('change_type', sa.Text(), nullable=False),
    sa.Column('rollback_from_version', sa.Integer(), nullable=True),
    sa.Column('is_published', sa.Boolean(), server_default=sa.false(), nullable=False),
    sa.Column('created_by', sa.Text(), nullable=False),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.PrimaryKeyConstraint('id'),
    sa.UniqueConstraint('prod_solution_id', 'version', name='uq_prod_solution_dag_version')
    )
    op.create_index('idx_prod_solution_dag_solution_version', 'prod_solution_dag', ['prod_solution_id', 'version'], unique=False)
    op.create_table('prod_workspace_assistant_session',
    sa.Column('user_id', sa.Text(), nullable=False),
    sa.Column('workspace_id', sa.Text(), nullable=False),
    sa.Column('biz_role_id', sa.Text(), nullable=False),
    sa.Column('session_id', sa.Text(), nullable=False),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.Column('updated_at', sa.Text(), nullable=False),
    sa.PrimaryKeyConstraint('user_id', 'workspace_id', 'biz_role_id')
    )
    op.create_index('idx_prod_workspace_assistant_session_session', 'prod_workspace_assistant_session', ['session_id'], unique=False)
    op.create_table('scheduled_tasks',
    sa.Column('id', sa.Text(), nullable=False),
    sa.Column('user_id', sa.Text(), nullable=False),
    sa.Column('title', sa.Text(), nullable=False),
    sa.Column('prompt', sa.Text(), nullable=False),
    sa.Column('cron', sa.Text(), nullable=False),
    sa.Column('timezone', sa.Text(), nullable=False),
    sa.Column('enabled', sa.Boolean(), nullable=False),
    sa.Column('expires_at', sa.Text(), nullable=True),
    sa.Column('skip_confirmations', sa.Boolean(), nullable=False),
    sa.Column('model', sa.Text(), nullable=True),
    sa.Column('next_run_at', sa.Text(), nullable=True),
    sa.Column('last_run_at', sa.Text(), nullable=True),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.Column('updated_at', sa.Text(), nullable=False),
    sa.PrimaryKeyConstraint('id')
    )
    op.create_index('idx_scheduled_tasks_due', 'scheduled_tasks', ['enabled', 'next_run_at'], unique=False)
    op.create_index('idx_scheduled_tasks_user', 'scheduled_tasks', ['user_id'], unique=False)
    op.create_table('user_admins',
    sa.Column('user_id', sa.Text(), nullable=False),
    sa.Column('source', sa.Text(), nullable=False),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.PrimaryKeyConstraint('user_id')
    )
    op.create_table('user_api_keys',
    sa.Column('id', sa.Text(), nullable=False),
    sa.Column('user_id', sa.Text(), nullable=False),
    sa.Column('name', sa.Text(), nullable=False),
    sa.Column('key_hash', sa.Text(), nullable=False),
    sa.Column('key_prefix', sa.Text(), nullable=False),
    sa.Column('key_suffix', sa.Text(), nullable=False),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.Column('last_used_at', sa.Text(), nullable=True),
    sa.Column('revoked_at', sa.Text(), nullable=True),
    sa.Column('plaintext', sa.Text(), nullable=True),
    sa.PrimaryKeyConstraint('id'),
    sa.UniqueConstraint('key_hash')
    )
    op.create_index('idx_user_api_keys_hash_active', 'user_api_keys', ['key_hash'], unique=False, sqlite_where=sa.text('revoked_at IS NULL'), postgresql_where=sa.text('revoked_at IS NULL'))
    op.create_index('idx_user_api_keys_user', 'user_api_keys', ['user_id', 'revoked_at'], unique=False)
    op.create_table('user_biz_role_whitelist',
    sa.Column('user_id', sa.Text(), nullable=False),
    sa.Column('solution_id', sa.Text(), nullable=False),
    sa.Column('biz_role_id', sa.Text(), nullable=False),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.PrimaryKeyConstraint('user_id', 'solution_id', 'biz_role_id')
    )
    op.create_table('user_env_bucket',
    sa.Column('user_id', sa.Text(), nullable=False),
    sa.Column('bucket', sa.Text(), nullable=False),
    sa.Column('env_json', sa.Text(), nullable=False),
    sa.Column('updated_at', sa.TIMESTAMP(), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=True),
    sa.PrimaryKeyConstraint('user_id', 'bucket')
    )
    op.create_table('user_preferences',
    sa.Column('user_id', sa.Text(), nullable=False),
    sa.Column('key', sa.Text(), nullable=False),
    sa.Column('value', sa.Text(), nullable=False),
    sa.Column('updated_at', sa.TIMESTAMP(), server_default=sa.text('(CURRENT_TIMESTAMP)'), nullable=True),
    sa.PrimaryKeyConstraint('user_id', 'key')
    )
    op.create_table('users',
    sa.Column('id', sa.Text(), nullable=False),
    sa.Column('username', sa.Text(), nullable=False),
    sa.Column('password_hash', sa.Text(), server_default='', nullable=False),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.Column('avatar_url', sa.Text(), nullable=True),
    sa.PrimaryKeyConstraint('id'),
    sa.UniqueConstraint('username')
    )
    op.create_table('scheduled_task_runs',
    sa.Column('id', sa.Text(), nullable=False),
    sa.Column('task_id', sa.Text(), nullable=False),
    sa.Column('user_id', sa.Text(), nullable=False),
    sa.Column('session_id', sa.Text(), nullable=True),
    sa.Column('status', sa.Text(), nullable=False),
    sa.Column('error', sa.Text(), nullable=True),
    sa.Column('triggered_at', sa.Text(), nullable=False),
    sa.Column('finished_at', sa.Text(), nullable=True),
    sa.ForeignKeyConstraint(['task_id'], ['scheduled_tasks.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id')
    )
    op.create_index('idx_scheduled_task_runs_task', 'scheduled_task_runs', ['task_id'], unique=False)
    op.create_index('idx_scheduled_task_runs_user', 'scheduled_task_runs', ['user_id'], unique=False)


def downgrade() -> None:
    op.drop_index('idx_scheduled_task_runs_user', table_name='scheduled_task_runs')
    op.drop_index('idx_scheduled_task_runs_task', table_name='scheduled_task_runs')
    op.drop_table('scheduled_task_runs')
    op.drop_table('users')
    op.drop_table('user_preferences')
    op.drop_table('user_env_bucket')
    op.drop_table('user_biz_role_whitelist')
    op.drop_index('idx_user_api_keys_user', table_name='user_api_keys')
    op.drop_index('idx_user_api_keys_hash_active', table_name='user_api_keys', sqlite_where=sa.text('revoked_at IS NULL'), postgresql_where=sa.text('revoked_at IS NULL'))
    op.drop_table('user_api_keys')
    op.drop_table('user_admins')
    op.drop_index('idx_scheduled_tasks_user', table_name='scheduled_tasks')
    op.drop_index('idx_scheduled_tasks_due', table_name='scheduled_tasks')
    op.drop_table('scheduled_tasks')
    op.drop_index('idx_prod_workspace_assistant_session_session', table_name='prod_workspace_assistant_session')
    op.drop_table('prod_workspace_assistant_session')
    op.drop_index('idx_prod_solution_dag_solution_version', table_name='prod_solution_dag')
    op.drop_table('prod_solution_dag')
    op.drop_index('idx_prod_solution_architecture_solution_version', table_name='prod_solution_architecture')
    op.drop_table('prod_solution_architecture')
    op.drop_table('prod_solution')
    op.drop_index('idx_oauth_accounts_user_id', table_name='oauth_accounts')
    op.drop_index('idx_oauth_accounts_union_id', table_name='oauth_accounts')
    op.drop_table('oauth_accounts')
    op.drop_index('idx_multica_user_token_identity', table_name='multica_user_token_map')
    op.drop_index('idx_multica_user_token_email', table_name='multica_user_token_map')
    op.drop_table('multica_user_token_map')

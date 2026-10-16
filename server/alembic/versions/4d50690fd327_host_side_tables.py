"""host side tables

Revision ID: 4d50690fd327
Revises: ae1993716782
Create Date: 2026-07-10 12:23:33.332614
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = '4d50690fd327'
down_revision: Union[str, None] = 'ae1993716782'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table('agent_biz_role',
    sa.Column('id', sa.Text(), nullable=False),
    sa.Column('user_id', sa.Text(), nullable=False),
    sa.Column('name', sa.Text(), nullable=False),
    sa.Column('icon', sa.Text(), server_default='', nullable=False),
    sa.Column('agent_id', sa.Text(), nullable=False),
    sa.Column('solution_id', sa.Text(), nullable=False),
    sa.Column('biz_role_id', sa.Text(), nullable=False),
    sa.Column('agent_template', sa.Text(), server_default='', nullable=False),
    sa.Column('initial_mode', sa.Text(), nullable=True),
    sa.Column('skills_json', sa.Text(), server_default='[]', nullable=False),
    sa.Column('skills_data_json', sa.Text(), server_default='{}', nullable=False),
    sa.Column('skills_data_raw_json', sa.Text(), server_default='{}', nullable=False),
    sa.Column('init_script', sa.Text(), server_default='', nullable=False),
    sa.Column('layout_type', sa.Text(), server_default='default', nullable=False),
    sa.Column('preview_urls_json', sa.Text(), server_default='[]', nullable=False),
    sa.Column('runtime_provider', sa.Text(), server_default='', nullable=False),
    sa.Column('visibility', sa.Text(), server_default='workspace', nullable=False),
    sa.Column('instructions', sa.Text(), server_default='', nullable=False),
    sa.Column('instantiated', sa.Boolean(), server_default=sa.text('false'), nullable=False),
    sa.Column('instantiated_agent_id', sa.Text(), nullable=True),
    sa.Column('instantiated_at', sa.Text(), nullable=True),
    sa.Column('instantiate_error', sa.Text(), nullable=True),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.Column('updated_at', sa.Text(), nullable=False),
    sa.PrimaryKeyConstraint('id')
    )
    op.create_index('idx_agent_biz_role_user_created', 'agent_biz_role', ['user_id', 'created_at'], unique=False)
    op.create_table('agent_biz_role_solution',
    sa.Column('solution_id', sa.Text(), nullable=False),
    sa.Column('solution_name', sa.Text(), nullable=False),
    sa.Column('layout_type', sa.Text(), nullable=False),
    sa.Column('initial_mode', sa.Text(), nullable=True),
    sa.Column('role_ids_json', sa.Text(), server_default='[]', nullable=False),
    sa.Column('synced_at', sa.Text(), nullable=False),
    sa.PrimaryKeyConstraint('solution_id')
    )
    op.create_table('agent_board_project',
    sa.Column('id', sa.Integer(), autoincrement=True, nullable=False),
    sa.Column('user_id', sa.Text(), nullable=False),
    sa.Column('name', sa.Text(), nullable=False),
    sa.Column('description', sa.Text(), server_default='', nullable=False),
    sa.Column('dir_path', sa.Text(), server_default='', nullable=False),
    sa.Column('create_mode', sa.Text(), server_default='blank', nullable=False),
    sa.Column('status', sa.Text(), server_default='pending', nullable=False),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.Column('updated_at', sa.Text(), nullable=False),
    sa.PrimaryKeyConstraint('id')
    )
    op.create_index('idx_agent_board_project_user_created', 'agent_board_project', ['user_id', 'created_at'], unique=False)
    op.create_table('llm_payloads',
    sa.Column('id', sa.Text(), nullable=False),
    sa.Column('session_id', sa.Text(), nullable=False),
    sa.Column('chat_run_id', sa.Text(), nullable=True),
    sa.Column('seq', sa.Integer(), nullable=False),
    sa.Column('model', sa.Text(), nullable=False),
    sa.Column('request_body_json', sa.Text(), nullable=False),
    sa.Column('response_summary_json', sa.Text(), nullable=True),
    sa.Column('started_at', sa.Text(), nullable=False),
    sa.Column('finished_at', sa.Text(), nullable=True),
    sa.Column('duration_ms', sa.Integer(), nullable=True),
    sa.Column('error', sa.Text(), nullable=True),
    sa.Column('source', sa.Text(), server_default='ui', nullable=True),
    sa.Column('prompt_tokens', sa.Integer(), nullable=True),
    sa.Column('completion_tokens', sa.Integer(), nullable=True),
    sa.Column('cached_tokens', sa.Integer(), nullable=True),
    sa.PrimaryKeyConstraint('id')
    )
    op.create_index('idx_payloads_session', 'llm_payloads', ['session_id', 'seq'], unique=False)
    op.create_table('memories',
    sa.Column('id', sa.Integer(), autoincrement=True, nullable=False),
    sa.Column('type', sa.Text(), nullable=False),
    sa.Column('content', sa.Text(), nullable=False),
    sa.Column('source_session', sa.Text(), nullable=False),
    sa.Column('user_id', sa.Text(), nullable=True),
    sa.Column('skill_name', sa.Text(), nullable=True),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.Column('hit_count', sa.Integer(), server_default=sa.text('0'), nullable=True),
    sa.Column('last_hit_at', sa.Text(), nullable=True),
    sa.Column('updated_at', sa.Text(), nullable=True),
    sa.Column('disabled', sa.Boolean(), server_default=sa.text('false'), nullable=True),
    sa.Column('record_type', sa.Text(), server_default='memory', nullable=True),
    sa.Column('scope', sa.Text(), nullable=True),
    sa.Column('owner', sa.Text(), nullable=True),
    sa.Column('topic', sa.Text(), nullable=True),
    sa.Column('mem0_id', sa.Text(), nullable=True),
    sa.Column('superseded_by', sa.Integer(), nullable=True),
    sa.Column('write_reason', sa.Text(), nullable=True),
    sa.PrimaryKeyConstraint('id')
    )
    op.create_table('quick_scenarios',
    sa.Column('id', sa.Integer(), autoincrement=True, nullable=False),
    sa.Column('user_id', sa.Text(), nullable=False),
    sa.Column('name', sa.Text(), nullable=False),
    sa.Column('prompt_template', sa.Text(), nullable=False),
    sa.Column('skills_json', sa.Text(), server_default='[]', nullable=False),
    sa.Column('preview_urls_json', sa.Text(), server_default='[]', nullable=False),
    sa.Column('init_script', sa.Text(), server_default='', nullable=False),
    sa.Column('icon', sa.Text(), server_default='✨', nullable=False),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.Column('updated_at', sa.Text(), nullable=False),
    sa.PrimaryKeyConstraint('id')
    )
    op.create_index('idx_quick_scenarios_user_created', 'quick_scenarios', ['user_id', 'created_at'], unique=False)
    op.create_table('sandbox_port_change_notifications',
    sa.Column('host_id', sa.Text(), nullable=False),
    sa.Column('session_id', sa.Text(), nullable=False),
    sa.Column('old_ports', sa.Text(), nullable=False),
    sa.Column('created_at', sa.Float(), nullable=False),
    sa.PrimaryKeyConstraint('host_id', 'session_id')
    )
    op.create_table('sandbox_port_pool',
    sa.Column('host_id', sa.Text(), nullable=False),
    sa.Column('host_port', sa.Integer(), nullable=False),
    sa.Column('session_id', sa.Text(), nullable=True),
    sa.Column('container_port', sa.Integer(), nullable=True),
    sa.Column('allocated_at', sa.Float(), nullable=True),
    sa.Column('released_at', sa.Float(), nullable=True),
    sa.PrimaryKeyConstraint('host_id', 'host_port')
    )
    op.create_index('idx_sandbox_port_session', 'sandbox_port_pool', ['host_id', 'session_id'], unique=False)
    op.create_table('session_extra_info',
    sa.Column('session_id', sa.Text(), nullable=False),
    sa.Column('extra_json', sa.Text(), nullable=False),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.Column('updated_at', sa.Text(), nullable=False),
    sa.PrimaryKeyConstraint('session_id')
    )
    op.create_table('session_extra_task_index',
    sa.Column('task_id', sa.Text(), nullable=False),
    sa.Column('session_id', sa.Text(), nullable=False),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.Column('updated_at', sa.Text(), nullable=False),
    sa.PrimaryKeyConstraint('task_id', 'session_id')
    )
    op.create_index('idx_session_extra_task_session', 'session_extra_task_index', ['session_id'], unique=False)
    op.create_index('idx_session_extra_task_task', 'session_extra_task_index', ['task_id'], unique=False)
    op.create_table('session_shares',
    sa.Column('token', sa.Text(), nullable=False),
    sa.Column('session_id', sa.Text(), nullable=False),
    sa.Column('created_by', sa.Text(), nullable=True),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.Column('expires_at', sa.Text(), nullable=True),
    sa.Column('revoked', sa.Boolean(), server_default=sa.text('false'), nullable=False),
    sa.PrimaryKeyConstraint('token')
    )
    op.create_index('idx_session_shares_session', 'session_shares', ['session_id'], unique=False)
    op.create_table('sessions',
    sa.Column('id', sa.Text(), nullable=False),
    sa.Column('intent', sa.Text(), nullable=False),
    sa.Column('status', sa.Text(), server_default='created', nullable=False),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.Column('updated_at', sa.Text(), nullable=False),
    sa.Column('plan_summary', sa.Text(), nullable=True),
    sa.Column('user_id', sa.Text(), nullable=True),
    sa.Column('solution_id', sa.Text(), nullable=True),
    sa.Column('biz_role_id', sa.Text(), nullable=True),
    sa.Column('template_id', sa.Text(), nullable=True),
    sa.Column('entry_type', sa.Text(), nullable=True),
    sa.Column('last_sequence', sa.Integer(), server_default=sa.text('0'), nullable=False),
    sa.Column('model', sa.Text(), nullable=True),
    sa.Column('shared', sa.Boolean(), server_default=sa.text('false'), nullable=False),
    sa.Column('primary_skill_id', sa.Text(), nullable=True),
    sa.Column('bound_skill_id', sa.Text(), nullable=True),
    sa.Column('replay_state', sa.Text(), nullable=True),
    sa.Column('is_pinned', sa.Boolean(), server_default=sa.text('false'), nullable=False),
    sa.Column('pinned_at', sa.Text(), nullable=True),
    sa.Column('is_example', sa.Boolean(), server_default=sa.text('false'), nullable=False),
    sa.Column('memory_enabled', sa.Boolean(), server_default=sa.text('true'), nullable=False),
    sa.Column('is_persistent', sa.Boolean(), server_default=sa.text('false'), nullable=True),
    sa.Column('is_headless', sa.Boolean(), server_default=sa.text('false'), nullable=False),
    sa.Column('session_env', sa.Text(), nullable=True),
    sa.Column('compaction_ratio', sa.Float(), nullable=True),
    sa.Column('workspace_id', sa.Text(), nullable=True),
    sa.Column('disable_tools_json', sa.Text(), server_default='[]', nullable=False),
    sa.PrimaryKeyConstraint('id')
    )


    op.create_table('agent_board_agent_config',
    sa.Column('id', sa.Integer(), autoincrement=True, nullable=False),
    sa.Column('project_id', sa.Integer(), nullable=False),
    sa.Column('agent_key', sa.Text(), nullable=False),
    sa.Column('alias', sa.Text(), server_default='', nullable=False),
    sa.Column('solution_id', sa.Text(), server_default='', nullable=False),
    sa.Column('biz_role_id', sa.Text(), server_default='', nullable=False),
    sa.Column('sort_order', sa.Integer(), server_default=sa.text('0'), nullable=False),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.Column('updated_at', sa.Text(), nullable=False),
    sa.ForeignKeyConstraint(['project_id'], ['agent_board_project.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id'),
    sa.UniqueConstraint('project_id', 'agent_key', name='idx_agent_board_agent_config_project_key')
    )
    op.create_table('agent_board_session',
    sa.Column('id', sa.Integer(), autoincrement=True, nullable=False),
    sa.Column('project_id', sa.Integer(), nullable=False),
    sa.Column('session_id', sa.Text(), nullable=False),
    sa.Column('session_type', sa.Text(), server_default='', nullable=False),
    sa.Column('label', sa.Text(), server_default='', nullable=False),
    sa.Column('solution_id', sa.Text(), server_default='', nullable=False),
    sa.Column('biz_role_id', sa.Text(), server_default='', nullable=False),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.ForeignKeyConstraint(['project_id'], ['agent_board_project.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id'),
    sa.UniqueConstraint('session_id', name='idx_agent_board_session_sid')
    )
    op.create_index('idx_agent_board_session_project', 'agent_board_session', ['project_id', 'created_at'], unique=False)
    op.create_table('payload_annotations',
    sa.Column('id', sa.Text(), nullable=False),
    sa.Column('payload_id', sa.Text(), nullable=False),
    sa.Column('session_id', sa.Text(), nullable=False),
    sa.Column('message_index', sa.Integer(), nullable=True),
    sa.Column('anchor_text', sa.Text(), nullable=False),
    sa.Column('anchor_offset', sa.Integer(), nullable=True),
    sa.Column('anchor_length', sa.Integer(), nullable=True),
    sa.Column('comment', sa.Text(), nullable=False),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.Column('updated_at', sa.Text(), nullable=False),
    sa.ForeignKeyConstraint(['payload_id'], ['llm_payloads.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id')
    )
    op.create_index('idx_annotations_payload', 'payload_annotations', ['payload_id'], unique=False)
    op.create_index('idx_annotations_session', 'payload_annotations', ['session_id'], unique=False)


    op.create_table('agent_board_task',
    sa.Column('id', sa.Integer(), autoincrement=True, nullable=False),
    sa.Column('project_id', sa.Integer(), nullable=False),
    sa.Column('title', sa.Text(), server_default='', nullable=False),
    sa.Column('description', sa.Text(), server_default='', nullable=False),
    sa.Column('status', sa.Text(), server_default='unassigned', nullable=False),
    sa.Column('assignee_type', sa.Text(), server_default='user', nullable=False),
    sa.Column('assignee_name', sa.Text(), server_default='', nullable=False),
    sa.Column('agent_config_id', sa.Integer(), nullable=True),
    sa.Column('session_id', sa.Text(), nullable=True),
    sa.Column('solution_id', sa.Text(), nullable=True),
    sa.Column('biz_role_id', sa.Text(), nullable=True),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.Column('updated_at', sa.Text(), nullable=False),
    sa.Column('origin_session_id', sa.Text(), nullable=True),
    sa.ForeignKeyConstraint(['agent_config_id'], ['agent_board_agent_config.id'], ondelete='SET NULL'),
    sa.ForeignKeyConstraint(['project_id'], ['agent_board_project.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id')
    )
    op.create_index('idx_agent_board_task_project_status', 'agent_board_task', ['project_id', 'status', 'created_at'], unique=False)


    op.create_table('agent_board_task_event',
    sa.Column('id', sa.Integer(), autoincrement=True, nullable=False),
    sa.Column('project_id', sa.Integer(), nullable=False),
    sa.Column('task_id', sa.Integer(), nullable=False),
    sa.Column('session_id', sa.Text(), server_default='', nullable=False),
    sa.Column('source_id', sa.Text(), server_default='', nullable=False),
    sa.Column('kind', sa.Text(), server_default='', nullable=False),
    sa.Column('description', sa.Text(), server_default='', nullable=False),
    sa.Column('err_msg', sa.Text(), server_default='', nullable=False),
    sa.Column('actor', sa.Text(), server_default='agent', nullable=False),
    sa.Column('payload_json', sa.Text(), server_default='', nullable=False),
    sa.Column('created_at', sa.Text(), nullable=False),
    sa.ForeignKeyConstraint(['project_id'], ['agent_board_project.id'], ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['task_id'], ['agent_board_task.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('id'),
    sa.UniqueConstraint('task_id', 'session_id', 'source_id', name='idx_agent_board_task_event_source')
    )
    op.create_index('idx_agent_board_task_event_task_created', 'agent_board_task_event', ['project_id', 'task_id', 'created_at'], unique=False)


def downgrade() -> None:
    op.drop_index('idx_agent_board_task_event_task_created', table_name='agent_board_task_event')
    op.drop_table('agent_board_task_event')
    op.drop_index('idx_agent_board_task_project_status', table_name='agent_board_task')
    op.drop_table('agent_board_task')
    op.drop_index('idx_annotations_session', table_name='payload_annotations')
    op.drop_index('idx_annotations_payload', table_name='payload_annotations')
    op.drop_table('payload_annotations')
    op.drop_index('idx_agent_board_session_project', table_name='agent_board_session')
    op.drop_table('agent_board_session')
    op.drop_table('agent_board_agent_config')
    op.drop_table('sessions')
    op.drop_index('idx_session_shares_session', table_name='session_shares')
    op.drop_table('session_shares')
    op.drop_index('idx_session_extra_task_task', table_name='session_extra_task_index')
    op.drop_index('idx_session_extra_task_session', table_name='session_extra_task_index')
    op.drop_table('session_extra_task_index')
    op.drop_table('session_extra_info')
    op.drop_index('idx_sandbox_port_session', table_name='sandbox_port_pool')
    op.drop_table('sandbox_port_pool')
    op.drop_table('sandbox_port_change_notifications')
    op.drop_index('idx_quick_scenarios_user_created', table_name='quick_scenarios')
    op.drop_table('quick_scenarios')
    op.drop_table('memories')
    op.drop_index('idx_payloads_session', table_name='llm_payloads')
    op.drop_table('llm_payloads')
    op.drop_index('idx_agent_board_project_user_created', table_name='agent_board_project')
    op.drop_table('agent_board_project')
    op.drop_table('agent_biz_role_solution')
    op.drop_index('idx_agent_biz_role_user_created', table_name='agent_biz_role')
    op.drop_table('agent_biz_role')

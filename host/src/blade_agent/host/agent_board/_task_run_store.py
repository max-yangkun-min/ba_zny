"""Column lists shared by the board readers."""

from ..db_models import AgentBoardTask as AgentBoardTaskRow
from ..db_models import AgentBoardTaskEvent as AgentBoardTaskEventRow

TASK_COLUMNS = (
    AgentBoardTaskRow.id,
    AgentBoardTaskRow.project_id,
    AgentBoardTaskRow.title,
    AgentBoardTaskRow.description,
    AgentBoardTaskRow.status,
    AgentBoardTaskRow.assignee_type,
    AgentBoardTaskRow.assignee_name,
    AgentBoardTaskRow.agent_config_id,
    AgentBoardTaskRow.session_id,
    AgentBoardTaskRow.solution_id,
    AgentBoardTaskRow.biz_role_id,
    AgentBoardTaskRow.origin_session_id,
    AgentBoardTaskRow.execution_json,
    AgentBoardTaskRow.active_run_id,
    AgentBoardTaskRow.created_at,
    AgentBoardTaskRow.updated_at,
    AgentBoardTaskRow.assignee_user_id,
)

TASK_EVENT_COLUMNS = (
    AgentBoardTaskEventRow.id,
    AgentBoardTaskEventRow.project_id,
    AgentBoardTaskEventRow.task_id,
    AgentBoardTaskEventRow.session_id,
    AgentBoardTaskEventRow.source_id,
    AgentBoardTaskEventRow.kind,
    AgentBoardTaskEventRow.description,
    AgentBoardTaskEventRow.err_msg,
    AgentBoardTaskEventRow.actor,
    AgentBoardTaskEventRow.payload_json,
    AgentBoardTaskEventRow.created_at,
    AgentBoardTaskEventRow.run_id,
)

"""Local SQLite schema repairs for Agent Board development databases."""

from __future__ import annotations






# 老库里的看板会话没有这两列，只能从任务和运行记录倒推一次。任务这头只留得住
# 最新一次运行的会话，历史会话得靠运行记录；被人工接管替换掉的会话两头都查不到，
# 保持空值，表现和加这个字段之前一样。
BOARD_SESSION_BACKFILL_FROM_TASK = """
UPDATE agent_board_session
SET board_task_id = (
        SELECT t.id FROM agent_board_task t
        WHERE t.session_id = agent_board_session.session_id
        ORDER BY t.id DESC LIMIT 1
    ),
    board_task_origin_session_id = (
        SELECT t.origin_session_id FROM agent_board_task t
        WHERE t.session_id = agent_board_session.session_id
        ORDER BY t.id DESC LIMIT 1
    )
WHERE board_task_id IS NULL
  AND EXISTS (
        SELECT 1 FROM agent_board_task t
        WHERE t.session_id = agent_board_session.session_id
  )
"""

BOARD_SESSION_BACKFILL_FROM_RUN = """
UPDATE agent_board_session
SET board_task_id = (
        SELECT r.task_id FROM agent_board_task_run r
        WHERE r.session_id = agent_board_session.session_id
        ORDER BY r.id DESC LIMIT 1
    ),
    board_task_origin_session_id = (
        SELECT r.origin_session_id FROM agent_board_task_run r
        WHERE r.session_id = agent_board_session.session_id
        ORDER BY r.id DESC LIMIT 1
    )
WHERE board_task_id IS NULL
  AND EXISTS (
        SELECT 1 FROM agent_board_task_run r
        WHERE r.session_id = agent_board_session.session_id
  )
"""

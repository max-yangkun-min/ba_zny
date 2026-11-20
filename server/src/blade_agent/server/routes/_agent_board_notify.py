"""看板任务完成后通知前台会话。"""

from __future__ import annotations

import asyncio
import json
from typing import Any

from blade_agent.host.agent_board.models import AgentBoardTask, AgentBoardTaskStatus

from ..deps import (
    get_agent_board_store,
    get_engine,
    get_session_message_queue,
)
from ._agent_board_runtime import task_runtime_summary

def _latest_task_cycle_events(task: AgentBoardTask) -> list[Any]:
    if task.active_run_id is None:
        return []
    return get_agent_board_store().list_task_events(
        task.project_id,
        task.id,
        run_id=task.active_run_id,
    )


def _extract_submit_summary(task: AgentBoardTask) -> str:
    for event in reversed(_latest_task_cycle_events(task)):
        if event.kind != "submit_result" or not event.payload_json:
            continue
        try:
            payload = json.loads(event.payload_json)
        except Exception:
            continue
        if isinstance(payload, dict):
            return str(payload.get("summary") or "").strip()
    return ""


def _task_was_stopped(task: AgentBoardTask) -> bool:
    return any(
        event.kind == "stopped"
        for event in reversed(_latest_task_cycle_events(task))
    )


def build_task_notification_message(
    task: AgentBoardTask,
    runtime_summary: dict[str, Any],
    session_failed: bool = False,
    stopped: bool = False,
) -> str:
    summary = _extract_submit_summary(task) or runtime_summary.get(
        "runtime_description", ""
    )
    err_msg = runtime_summary.get("runtime_err_msg", "")
    outputs = runtime_summary.get("outputs", [])
    status_label = "已完成" if task.status == AgentBoardTaskStatus.DONE else "待审核"

    if stopped:
        parts = [
            f"看板任务「{task.title}」(#{task.id}) 已停止执行，"
            f"状态已更新为「{status_label}」。可能保留了部分修改，请检查现场后决定后续处理。",
        ]
    else:
        if err_msg or session_failed:
            status_label = "失败"
        parts = [
            f"看板任务「{task.title}」(#{task.id}) 已完成执行，"
            f"状态已更新为「{status_label}」。",
        ]
    if summary:
        parts.append(f"结果摘要：{summary}")
    for output in outputs if isinstance(outputs, list) else []:
        if not isinstance(output, dict):
            continue
        if output.get("type") == "text" and output.get("content"):
            parts.append(f"文本交付物：{output['content']}")
    if err_msg:
        parts.append(f"错误信息：{err_msg}")
    try:
        execution = json.loads(task.execution_json or "{}")
    except (TypeError, ValueError):
        execution = {}
    if execution.get("mode") == "git_worktree":
        parts.extend(
            [
                "代码交接信息：",
                f"- 项目工作目录：{execution.get('project_workspace_path', '')}",
                f"- 仓库身份：{execution.get('repo_identity', '')}",
                f"- 任务分支：{execution.get('branch', '')}",
                f"- 目标分支：{execution.get('target_branch', '')}",
                f"- 起点提交：{execution.get('base_sha', '')}",
                f"- 结果提交：{execution.get('head_sha', '')}",
                f"- 新增提交数：{execution.get('commit_count', 0)}",
                f"- 变更统计：{execution.get('diffstat', '') or '无文件变更'}",
            ]
        )
        if stopped:
            retained_path = (
                execution.get("worktree_root")
                or execution.get("workspace_path")
                or "未知"
            )
            parts.extend(
                [
                    f"- 停止时保留的 worktree：{retained_path}",
                    "- 其中可能包含未提交的部分修改，平台未自动合并或清理。",
                    "请先检查该 worktree，再决定继续修改、提交或手动清理。",
                ]
            )
        elif execution.get("target_head_sha"):
            parts.append(f"- 目标分支当前提交：{execution['target_head_sha']}")
        if not stopped and execution.get("target_branch_changed"):
            parts.append(
                "警告：目标分支在任务执行期间已发生变化，请核对主工作目录与任务分支后再决定如何整合。"
            )
        elif not stopped:
            parts.append("- 修改已在主工作目录：否")
        if not stopped:
            parts.append(
                "临时 worktree 已由平台清理，任务分支仍保留在项目仓库中。"
                "请自行检查提交并决定如何合并。"
            )
    elif execution.get("mode") == "shared_workspace":
        parts.extend(
            [
                "代码交接信息：",
                "- 执行模式：共享工作目录",
                f"- 使用共享目录的原因：{execution.get('serial_reason', '')}",
                "- 修改已在主工作目录：是",
                "请检查项目现场并继续处理。",
            ]
        )
    else:
        parts.append("请根据结果和项目现场进行后续处理。")
    body = "\n".join(parts)
    return f"<system-notification>\n{body}\n</system-notification>"


async def notify_origin_session(
    task: AgentBoardTask,
    exclude_session_id: str | None,
    *,
    request_id: str | None = None,
) -> bool:
    store = get_agent_board_store()
    project = await asyncio.to_thread(store.get, task.project_id)
    if project is None:
        return False

    engine = get_engine()

    target_sid = task.origin_session_id
    if not target_sid or target_sid == exclude_session_id:
        return False
    session = await asyncio.to_thread(engine.session_manager.index.get, target_sid)
    if (
        session is None
        or session.is_headless
        or not await asyncio.to_thread(store.is_member, project.id, session.user_id)
    ):
        return False

    task_session = (
        await asyncio.to_thread(engine.session_manager.index.get, task.session_id)
        if task.session_id else None
    )
    session_failed = task_session is not None and task_session.status.value in {
        "failed",
        "error",
    }

    runtime_summary = await asyncio.to_thread(task_runtime_summary, task)
    message = await asyncio.to_thread(
        build_task_notification_message,
        task,
        runtime_summary,
        session_failed=session_failed,
        stopped=await asyncio.to_thread(_task_was_stopped, task),
    )

    await get_session_message_queue().append_notification(target_sid, message, request_id=request_id)
    return True

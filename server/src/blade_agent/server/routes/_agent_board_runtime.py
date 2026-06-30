from __future__ import annotations

import asyncio
import json
import re
from pathlib import Path
from typing import Any

HEADLESS_TASK_OUTPUT_SCHEMA = {
    "type": "object",
    "properties": {
        "summary": {
            "type": "string",
            "description": "任务结果摘要。完成或失败时都应填写。",
        },
        "pr_url": {
            "type": "string",
            "description": "可选。代码任务创建了 PR 时填写完整 PR 链接；非代码任务可以留空。",
        }
    },
    "required": ["summary"],
}

_PR_URL_PATTERN = re.compile(r"https?://\S+/pulls/\d+")


def _parse_tool_arguments(value: object) -> dict[str, object]:
    if isinstance(value, dict):
        return value
    if not isinstance(value, str):
        return {}
    try:
        parsed = json.loads(value)
    except Exception:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def extract_pr_url(payload_json: str) -> str:
    if not payload_json:
        return ""
    try:
        payload = json.loads(payload_json)
    except Exception:
        return ""
    if not isinstance(payload, dict):
        return ""
    for key in ("pr_url", "pull_request_url", "pr_link"):
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    for value in payload.values():
        if isinstance(value, str):
            match = _PR_URL_PATTERN.search(value)
            if match:
                return match.group(0)
    return ""


def sync_task_runtime_events(task: Any) -> None:
    from ..deps import get_engine, get_agent_board_store

    if not task.session_id:
        return
    try:
        history = get_engine().session_manager.history_store(task.session_id)
        if not history.load():
            return
        entries = history.entries()
    except Exception:
        return
    store = get_agent_board_store()
    for entry in entries:
        entry_id = str(entry.get("id") or "")
        timestamp = str(entry.get("timestamp") or "")
        message = entry.get("message")
        if not entry_id or not isinstance(message, dict):
            continue
        for index, tool_call in enumerate(message.get("tool_calls") or []):
            if not isinstance(tool_call, dict):
                continue
            function = tool_call.get("function")
            if not isinstance(function, dict):
                continue
            name = str(function.get("name") or "")
            args = _parse_tool_arguments(function.get("arguments"))
            description = str(args.get("description") or "").strip()
            if not description:
                continue
            err_msg = str(args.get("err_msg") or "").strip() if name == "submit_result" else ""
            store.add_task_event(
                project_id=task.project_id,
                task_id=task.id,
                session_id=task.session_id,
                source_id=f"{entry_id}:{index}",
                kind="submit_result" if name == "submit_result" else "tool_description",
                description=description,
                err_msg=err_msg,
                payload_json=json.dumps(args, ensure_ascii=False),
                created_at=timestamp or None,
            )


def task_runtime_summary(task: Any) -> dict[str, str]:
    from ..deps import get_agent_board_store

    sync_task_runtime_events(task)
    events = get_agent_board_store().list_task_events(task.project_id, task.id)
    if not events:
        return {}
    submit_event = next(
        (event for event in reversed(events) if event.kind == "submit_result"), None
    )
    event = submit_event or events[-1]
    summary = {
        "runtime_description": event.description,
        "runtime_state": "error"
        if event.err_msg
        else ("success" if event.kind == "submit_result" else "running"),
        "runtime_err_msg": event.err_msg,
    }
    if submit_event is not None:
        pr_url = extract_pr_url(submit_event.payload_json)
        if pr_url:
            summary["runtime_pr_url"] = pr_url
    return summary


async def sync_repo_to_dir(repo_url: str, target_dir: Path, env: dict[str, str] | None = None) -> dict[str, str]:
    if not repo_url:
        return {}
    target_dir.mkdir(parents=True, exist_ok=True)

    is_git = (target_dir / ".git").is_dir()
    has_files = not is_git and any(target_dir.iterdir())

    if is_git:
        return await _run_git_sync(["git", "pull", "--ff-only"], target_dir, env)

    if not has_files:
        return await _run_git_sync(["git", "clone", repo_url, "."], target_dir, env)

    # 目录非空但没有 .git：先 init + fetch，再 reset 到远端默认分支
    # 任何步骤失败都清理 .git，避免后续 poll 走 git pull 路径无法恢复
    import shutil
    for step_cmd in (
        ["git", "init"],
        ["git", "remote", "add", "origin", repo_url],
        ["git", "fetch", "origin"],
    ):
        result = await _run_git_sync(step_cmd, target_dir, env)
        if result.get("repo_sync_state") == "failed":
            shutil.rmtree(target_dir / ".git", ignore_errors=True)
            return result

    # 检测远端默认分支，checkout 并设置跟踪（后续 sync 走 git pull）
    default_branch = await _detect_remote_default_branch(target_dir, env)
    if not default_branch:
        shutil.rmtree(target_dir / ".git", ignore_errors=True)
        return {"repo_sync_state": "skipped", "repo_sync_message": "远端仓库暂无分支，等待首次推送"}

    # 先 reset 覆盖本地文件，再 rename 分支到远端同名（避免 checkout 的 untracked file 冲突）
    reset_result = await _run_git_sync(
        ["git", "reset", "--hard", f"origin/{default_branch}"],
        target_dir,
        env,
    )
    if reset_result.get("repo_sync_state") == "failed":
        return reset_result
    await _run_git_sync(
        ["git", "branch", "-M", default_branch],
        target_dir,
        env,
    )
    await _run_git_sync(
        ["git", "branch", "--set-upstream-to", f"origin/{default_branch}"],
        target_dir,
        env,
    )
    return reset_result


async def _detect_remote_default_branch(target_dir: Path, env: dict[str, str] | None) -> str:
    """返回远端默认分支名，如果远端为空仓库（无任何 commit）则返回空字符串。"""
    proc = await asyncio.create_subprocess_exec(
        "git", "remote", "show", "origin",
        cwd=target_dir,
        env=env,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=15)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.communicate()
        return ""
    for line in stdout.decode(errors="replace").splitlines():
        if "HEAD branch:" in line:
            branch = line.split(":", 1)[1].strip()
            if branch == "(unknown)":
                return ""
            return branch
    return ""


async def _run_git_sync(command: list[str], target_dir: Path, env: dict[str, str] | None) -> dict[str, str]:
    proc = await asyncio.create_subprocess_exec(
        *command,
        cwd=target_dir,
        env=env,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=20)
    except asyncio.TimeoutError:
        proc.kill()
        await proc.communicate()
        return {"repo_sync_state": "failed", "repo_sync_message": "git 同步超时"}
    output = (stderr or stdout).decode(errors="replace").strip()
    if proc.returncode != 0:
        return {"repo_sync_state": "failed", "repo_sync_message": output or f"git exited {proc.returncode}"}
    return {"repo_sync_state": "ok", "repo_sync_message": output}

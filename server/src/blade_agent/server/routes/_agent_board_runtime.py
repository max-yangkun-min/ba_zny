from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit, urlunsplit

HEADLESS_TASK_OUTPUT_SCHEMA = {
    "type": "object",
    "properties": {
        "summary": {
            "type": "string",
            "description": "任务结果摘要。完成或失败时都应填写。",
        },
        "outputs": {
            "type": "array",
            "description": "任务交付物列表。没有交付物时填写空数组。",
            "items": {
                "oneOf": [
                    {
                        "type": "object",
                        "properties": {
                            "type": {"type": "string", "enum": ["text"]},
                            "content": {
                                "type": "string",
                                "description": "需要交付给用户的文本内容。",
                            },
                        },
                        "required": ["type", "content"],
                        "additionalProperties": False,
                    },
                    {
                        "type": "object",
                        "properties": {
                            "type": {"type": "string", "enum": ["gitea_pr"]},
                            "url": {
                                "type": "string",
                                "description": "完整的 Gitea PR 链接。",
                            },
                        },
                        "required": ["type", "url"],
                        "additionalProperties": False,
                    },
                ]
            },
        },
    },
    "required": ["summary", "outputs"],
}

# 只能在容器内解析、对宿主机浏览器无效的 host，需要改写成浏览器可见地址
_CONTAINER_ONLY_HOSTS = {"host.docker.internal", "host.containers.internal"}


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


def extract_task_outputs(payload_json: str) -> list[dict[str, str]]:
    if not payload_json:
        return []
    try:
        payload = json.loads(payload_json)
    except Exception:
        return []
    if not isinstance(payload, dict):
        return []
    outputs = payload.get("outputs")
    if not isinstance(outputs, list):
        return []
    result: list[dict[str, str]] = []
    for output in outputs:
        if not isinstance(output, dict):
            continue
        output_type = output.get("type")
        if output_type == "text":
            content = output.get("content")
            if isinstance(content, str) and content.strip():
                result.append({"type": "text", "content": content.strip()})
        elif output_type == "gitea_pr":
            url = output.get("url")
            if isinstance(url, str) and url.strip():
                result.append({"type": "gitea_pr", "url": url.strip()})
    return result


def extract_gitea_pr_url(payload_json: str) -> str:
    for output in extract_task_outputs(payload_json):
        if output["type"] == "gitea_pr":
            return output["url"]
    return ""


def rewrite_url_host(url: str) -> str:
    """把容器视角地址的 PR 链接改写成浏览器可见地址。

    智能体在沙盒里生成的 PR 链接，host 可能是 host.docker.internal 这类「容器视角
    的宿主机」地址，直接给宿主机浏览器打开会失败。这类地址本质就等价于 localhost
    （同一宿主机、同一端口），所以仅把 host 换成 localhost，scheme/端口/路径全部保留。
    已经是浏览器可见 host 的链接（含指向其它 Gitea 服务器的）原样返回。
    """
    if not url:
        return url
    src = urlsplit(url)
    if (src.hostname or "") not in _CONTAINER_ONLY_HOSTS:
        return url
    port = f":{src.port}" if src.port else ""
    return urlunsplit((src.scheme, f"localhost{port}", src.path, src.query, src.fragment))


# 每个 (session, task) 已同步过的历史文件签名 (mtime_ns, size)。
# 看板列表 GET 会对每个任务调用 sync，而解析整份 session.jsonl 很贵；
# 文件没变时直接跳过，只有历史真的追加了才重新解析。
_synced_history_signatures: dict[tuple[str, int], tuple[int, int]] = {}


def sync_task_runtime_events(task: Any) -> None:
    from ..deps import get_engine, get_agent_board_store

    if not task.session_id:
        return
    manager = get_engine().session_manager
    session_file = manager.history_dir(task.session_id) / "session.jsonl"
    try:
        stat = session_file.stat()
    except OSError:
        return
    cache_key = (task.session_id, task.id)
    signature = (stat.st_mtime_ns, stat.st_size)
    if _synced_history_signatures.get(cache_key) == signature:
        return
    try:
        history = manager.history_store(task.session_id)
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
    _synced_history_signatures[cache_key] = signature


def session_display_fields(session_id: str | None) -> dict[str, str]:
    """看板卡片展示用的会话字段：状态 + 智能体意图。"""
    from ..deps import get_engine

    session_status = ""
    session_intent = ""
    if session_id:
        session = get_engine().session_manager.index.get(session_id)
        if session is not None:
            session_status = session.status.value
            session_intent = (session.intent or "").strip()
            # 创建任务会话时写入的占位意图（见 _maybe_auto_run_task），
            # 对卡片展示没有信息量，置空让前端回退到任务标题
            if session_intent.startswith("看板任务 - "):
                session_intent = ""
    return {"session_status": session_status, "session_intent": session_intent}


def task_runtime_summary(task: Any) -> dict[str, Any]:
    from ..deps import get_agent_board_store

    sync_task_runtime_events(task)
    events = get_agent_board_store().list_task_events(task.project_id, task.id)
    if not events:
        return {}
    submit_event = next(
        (event for event in reversed(events) if event.kind == "submit_result"), None
    )
    event = submit_event or events[-1]
    summary: dict[str, Any] = {
        "runtime_description": event.description,
        "runtime_state": "error"
        if event.err_msg
        else ("success" if event.kind == "submit_result" else "running"),
        "runtime_err_msg": event.err_msg,
    }
    if submit_event is not None:
        outputs = extract_task_outputs(submit_event.payload_json)
        for output in outputs:
            if output["type"] == "gitea_pr":
                output["url"] = rewrite_url_host(output["url"])
        summary["outputs"] = outputs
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

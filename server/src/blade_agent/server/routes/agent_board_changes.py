"""Project code-change routes backed by Gitea pull requests."""

from __future__ import annotations

import asyncio
import os
import re
from dataclasses import asdict
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlparse

import httpx
from fastapi import APIRouter, Depends, HTTPException

from blade_agent.host.agent_board.models import AgentBoardProject, AgentBoardTask, AgentBoardTaskStatus
from blade_agent.server.auth import AuthenticatedUser, PLATFORM_USER_ID, UserDB
from blade_agent.server.deps import (
    get_agent_board_store,
    get_current_auth,
    get_current_user_id,
    get_user_db,
)

from ._agent_board_runtime import extract_gitea_pr_url, sync_repo_to_dir
from ._agent_board_messages import _gitea_clone_url
from .agent_board import _resolve_dir_path, _get_user_home_or_raise

router = APIRouter(prefix="/api/agent-board", tags=["agent-board"])


async def _warm_gitea_cred(
    user_id: str,
    *,
    user_db: UserDB | None = None,
    bearer_token: str | None = None,
) -> None:
    """在线程池中阻塞预热 BO credential cache，供后续同步调用取到热缓存。"""
    from blade_agent.server.deps import get_gitea_credential

    if user_db is not None:
        has_base_url = _env_value(user_id, user_db, "GITEA_URL", "GITEA_HOST")
        has_token = _env_value(
            user_id, user_db, "GITEA_TOKEN", "GIT_ACCESS_TOKEN", "GIT_PASSWORD"
        )
        if has_base_url and has_token:
            return
    await asyncio.to_thread(
        get_gitea_credential,
        user_id,
        blocking=True,
        bearer_token=bearer_token,
    )

_TIMEOUT = 15.0
_PR_NUMBER_RE = re.compile(r"/(?:pulls|pull)/(?P<number>\d+)(?:$|[/?#])")


def _headers(token: str, accept: str = "application/json") -> dict[str, str]:
    return {"Authorization": f"token {token}", "Accept": accept, "Content-Type": "application/json"}


def _get_project_or_404(project_id: int, user_id: str) -> AgentBoardProject:
    project = get_agent_board_store().get_for_user(project_id, user_id)
    if not project:
        raise HTTPException(404, "项目不存在")
    return project


def _env_value(user_id: str, user_db: UserDB, *names: str) -> str:
    user_env = user_db.get_env_bucket(user_id, "global")
    platform_env = user_db.get_env_bucket(PLATFORM_USER_ID, "global")
    for name in names:
        value = user_env.get(name) or platform_env.get(name) or os.environ.get(name)
        if value:
            return value.strip()
    return ""


def _gitea_base_url(user_id: str, user_db: UserDB) -> str:
    from blade_agent.server.deps import get_gitea_credential

    value = _env_value(user_id, user_db, "GITEA_URL", "GITEA_HOST")
    if not value:
        bo_cred = get_gitea_credential(user_id)
        value = bo_cred.base_url if bo_cred else ""
    return value.rstrip("/").replace("host.docker.internal", "localhost")


def _gitea_token(user_id: str, user_db: UserDB) -> str:
    from blade_agent.server.deps import get_gitea_credential

    value = _env_value(user_id, user_db, "GITEA_TOKEN", "GIT_ACCESS_TOKEN", "GIT_PASSWORD")
    if not value:
        bo_cred = get_gitea_credential(user_id)
        value = bo_cred.token if bo_cred else ""
    return value


def _repo_owner_name(project: AgentBoardProject) -> tuple[str, str]:
    repo = project.gitea_repo.strip().removesuffix(".git")
    if not repo:
        raise HTTPException(400, "项目未绑定代码仓库")
    if repo.startswith(("http://", "https://")):
        parsed = urlparse(repo)
        parts = [part for part in parsed.path.strip("/").split("/") if part]
    elif repo.startswith("git@"):
        path = repo.split(":", 1)[1] if ":" in repo else repo
        parts = [part for part in path.strip("/").split("/") if part]
    else:
        parts = [part for part in repo.strip("/").split("/") if part]
    if len(parts) < 2:
        raise HTTPException(400, "代码仓库地址格式不正确")
    return parts[-2], parts[-1]


def _repo_clone_url(project: AgentBoardProject, base_url: str) -> str:
    repo = project.gitea_repo.strip()
    if not repo:
        return ""
    if repo.startswith(("http://", "https://", "ssh://", "git@")):
        return repo if repo.endswith(".git") else f"{repo}.git"
    if not base_url:
        return _gitea_clone_url(repo)
    return f"{base_url}/{repo.removesuffix('.git')}.git"


def _git_auth_env(repo_url: str, token: str) -> dict[str, str] | None:
    if not token or not repo_url.startswith(("http://", "https://")):
        return None
    env = os.environ.copy()
    env["GIT_CONFIG_COUNT"] = "1"
    env["GIT_CONFIG_KEY_0"] = f"http.{repo_url.removesuffix('.git')}.extraHeader"
    env["GIT_CONFIG_VALUE_0"] = "Authorization: Basic " + __import__("base64").b64encode(f"git:{token}".encode()).decode()
    return env


def _project_root(project: AgentBoardProject, user_id: str) -> Path:
    return _resolve_dir_path(project.dir_path, _get_user_home_or_raise(user_id))


def _pr_number_from_url(url: str) -> int | None:
    match = _PR_NUMBER_RE.search(url)
    return int(match.group("number")) if match else None


def _task_pr_url(task: AgentBoardTask) -> str:
    store = get_agent_board_store()
    events = store.list_task_events(task.project_id, task.id)
    for event in reversed(events):
        pr_url = extract_gitea_pr_url(event.payload_json)
        if pr_url:
            return pr_url
    return ""


def _task_by_pr_number(project_id: int) -> dict[int, AgentBoardTask]:
    store = get_agent_board_store()
    result: dict[int, AgentBoardTask] = {}
    for task in store.list_tasks(project_id):
        number = _pr_number_from_url(_task_pr_url(task))
        if number is not None:
            result[number] = task
    return result


def _api_error(resp: httpx.Response) -> HTTPException:
    detail = resp.text.strip() or f"Gitea API {resp.status_code}"
    try:
        parsed = resp.json()
        if isinstance(parsed, dict):
            detail = str(parsed.get("message") or parsed.get("detail") or detail)
    except ValueError:
        pass
    return HTTPException(resp.status_code if resp.status_code < 500 else 502, detail)


async def _gitea_get(base_url: str, token: str, path: str, *, accept: str = "application/json", params: dict | None = None) -> Any:
    async with httpx.AsyncClient(timeout=_TIMEOUT) as client:
        resp = await client.get(f"{base_url}{path}", headers=_headers(token, accept), params=params)
    if resp.status_code >= 400:
        raise _api_error(resp)
    return resp.text if accept != "application/json" else resp.json()


async def _gitea_post_response(base_url: str, token: str, path: str, payload: dict | None = None) -> httpx.Response:
    async with httpx.AsyncClient(timeout=_TIMEOUT) as client:
        return await client.post(f"{base_url}{path}", headers=_headers(token), json=payload or {})


async def _gitea_post(base_url: str, token: str, path: str, payload: dict | None = None) -> Any:
    resp = await _gitea_post_response(base_url, token, path, payload)
    if resp.status_code >= 400:
        raise _api_error(resp)
    if not resp.content:
        return {"ok": True}
    return resp.json()


async def _gitea_patch(base_url: str, token: str, path: str, payload: dict | None = None):
    async with httpx.AsyncClient(timeout=_TIMEOUT) as client:
        resp = await client.patch(
            f"{base_url}{path}",
            headers=_headers(token),
            json=payload or {},
        )
    if resp.status_code >= 400:
        raise _api_error(resp)
    if not resp.content:
        return {"ok": True}
    return resp.json()


def _is_try_again_later(resp: httpx.Response) -> bool:
    if resp.status_code < 400:
        return False
    try:
        parsed = resp.json()
        message = str(parsed.get("message") or "")
    except ValueError:
        message = resp.text
    return "try again later" in message.lower()


async def _merge_pull_request_with_retry(base_url: str, token: str, owner: str, repo: str, number: int) -> Any:
    path = f"/api/v1/repos/{quote(owner)}/{quote(repo)}/pulls/{number}/merge"
    for attempt in range(4):
        resp = await _gitea_post_response(base_url, token, path, {"Do": "merge"})
        if resp.status_code < 400:
            return resp.json() if resp.content else {"ok": True}
        if not _is_try_again_later(resp) or attempt == 3:
            raise _api_error(resp)
        await asyncio.sleep(1 + attempt)
    raise HTTPException(409, "Gitea 正在计算拉取请求是否可合并，请稍后重试")


async def _repo_data(base_url: str, token: str, owner: str, repo: str) -> Any:
    return await _gitea_get(base_url, token, f"/api/v1/repos/{quote(owner)}/{quote(repo)}")


def _branch_protection_allows_only_pr(raw: Any) -> bool:
    if not isinstance(raw, dict):
        return False
    if raw.get("enable_push") is not False:
        return False
    # Gitea 1.22 does not include enable_force_push in the branch protection
    # response. Treat the missing field as disabled; newer versions still return
    # False when force-push is blocked.
    if raw.get("enable_force_push", False) is not False:
        return False
    for key in (
        "push_whitelist_usernames",
        "push_whitelist_teams",
        "push_whitelist_deploy_keys",
        "force_push_whitelist_usernames",
        "force_push_whitelist_teams",
        "force_push_whitelist_deploy_keys",
    ):
        if raw.get(key):
            return False
    return True


def _repo_slug_from_project(project: AgentBoardProject) -> str:
    value = project.name.strip().lower()
    slug = re.sub(r"[^a-z0-9]+", "-", value).strip("-")
    slug = re.sub(r"-+", "-", slug)
    if not slug or not re.search(r"[a-z]", slug):
        slug = f"app-{project.id}"
    return slug[:80].strip("-") or f"app-{project.id}"


async def _gitea_get_repo_or_none(
    base_url: str, token: str, owner: str, repo: str
) -> Any:
    try:
        return await _gitea_get(
            base_url,
            token,
            f"/api/v1/repos/{quote(owner)}/{quote(repo)}",
        )
    except HTTPException as exc:
        if exc.status_code == 404:
            return None
        raise


async def _ensure_project_repo(
    project: AgentBoardProject, base_url: str, token: str,
    *, skip_auto_init: bool = False,
) -> tuple[str, str, dict, bool]:
    user = await _gitea_get(base_url, token, "/api/v1/user")
    owner = str(user.get("login") or user.get("username") or "").strip()
    if not owner:
        raise HTTPException(502, "无法识别当前 Gitea 用户")

    created = False
    if project.gitea_repo.strip():
        owner, repo = _repo_owner_name(project)
        repo_payload = await _gitea_get_repo_or_none(base_url, token, owner, repo)
        if repo_payload is None:
            raise HTTPException(404, f"Gitea 仓库不存在: {owner}/{repo}")
        return owner, repo, repo_payload, created

    repo = _repo_slug_from_project(project)
    repo_payload = await _gitea_get_repo_or_none(base_url, token, owner, repo)
    if repo_payload is None:
        repo_payload = await _gitea_post(
            base_url,
            token,
            "/api/v1/user/repos",
            {
                "name": repo,
                "description": project.description or project.name,
                "private": True,
                "auto_init": not skip_auto_init,
                "default_branch": "main",
            },
        )
        created = True
    return owner, repo, repo_payload, created


async def _ensure_main_branch_protection(
    base_url: str, token: str, owner: str, repo: str, branch: str
) -> Any:
    payload = {
        "rule_name": branch,
        "enable_push": False,
        "enable_force_push": False,
        "enable_push_whitelist": False,
        "push_whitelist_usernames": [],
        "push_whitelist_teams": [],
        "push_whitelist_deploy_keys": False,
        "force_push_whitelist_usernames": [],
        "force_push_whitelist_teams": [],
        "force_push_whitelist_deploy_keys": False,
    }
    path = (
        f"/api/v1/repos/{quote(owner)}/{quote(repo)}"
        f"/branch_protections/{quote(branch)}"
    )
    try:
        existing = await _gitea_get(base_url, token, path)
    except HTTPException as exc:
        if exc.status_code != 404:
            raise
        created = await _gitea_post(
            base_url,
            token,
            f"/api/v1/repos/{quote(owner)}/{quote(repo)}/branch_protections",
            payload,
        )
        existing = (
            created
            if _branch_protection_allows_only_pr(created)
            else await _gitea_get(base_url, token, path)
        )
    else:
        if not _branch_protection_allows_only_pr(existing):
            patched = await _gitea_patch(base_url, token, path, payload)
            existing = (
                patched
                if _branch_protection_allows_only_pr(patched)
                else await _gitea_get(base_url, token, path)
            )
    if not _branch_protection_allows_only_pr(existing):
        raise HTTPException(502, "main 分支保护未达到仅允许 PR 合并的要求")
    return existing


async def _commit_include_files(
    base_url: str, token: str, owner: str, repo: str, branch: str,
    include_path: str, user_id: str,
) -> int:
    """将 include_path 目录下的文件提交到仓库，返回提交的文件数。"""
    import base64

    user_home = _get_user_home_or_raise(user_id)
    include_dir = _resolve_dir_path(include_path, user_home)
    if not include_dir.is_dir():
        return 0

    files: list[tuple[str, bytes]] = []
    for file_path in sorted(include_dir.rglob("*")):
        if not file_path.is_file():
            continue
        rel = file_path.relative_to(include_dir).as_posix()
        files.append((rel, file_path.read_bytes()))

    if not files:
        return 0

    for rel_path, content in files:
        await _gitea_post(
            base_url, token,
            f"/api/v1/repos/{quote(owner)}/{quote(repo)}/contents/{quote(rel_path, safe='')}",
            {
                "message": f"chore: add {rel_path}",
                "content": base64.b64encode(content).decode(),
                "branch": branch,
            },
        )
    return len(files)


@router.post("/projects/{project_id}/bootstrap")
async def bootstrap_project_repo(
    project_id: int,
    body: dict | None = None,
    current_auth: AuthenticatedUser = Depends(get_current_auth),
    user_db: UserDB = Depends(get_user_db),
):
    user_id = current_auth.user_id
    include_path = (body or {}).get("include_path", "")
    project = _get_project_or_404(project_id, user_id)
    await _warm_gitea_cred(user_id, user_db=user_db, bearer_token=current_auth.token)
    base_url = _gitea_base_url(user_id, user_db)
    token = _gitea_token(user_id, user_db)
    if not base_url:
        raise HTTPException(
            400,
            "缺少 GITEA_URL。Stop: 项目仓库初始化不能继续；不要继续探测其它 API。请先配置用户/平台环境变量 GITEA_URL 与 GITEA_TOKEN，或启用 Blade OAuth 的 Gitea broker。",
        )
    if not token:
        raise HTTPException(
            400,
            "缺少 GITEA_TOKEN。Stop: 项目仓库初始化不能继续；不要继续探测其它 API。请先配置用户/平台环境变量 GITEA_URL 与 GITEA_TOKEN，或启用 Blade OAuth 的 Gitea broker。",
        )

    owner, repo, repo_payload, created = await _ensure_project_repo(
        project, base_url, token, skip_auto_init=bool(include_path)
    )
    branch = str(repo_payload.get("default_branch") or "main")

    # 在分支保护之前提交导入文件
    include_count = 0
    if include_path:
        include_count = await _commit_include_files(
            base_url, token, owner, repo, branch, include_path, user_id
        )
        if include_count > 0:
            import shutil
            user_home = _get_user_home_or_raise(user_id)
            include_dir = _resolve_dir_path(include_path, user_home)
            shutil.rmtree(include_dir, ignore_errors=True)

    protection = await _ensure_main_branch_protection(base_url, token, owner, repo, branch)
    repo_value = f"{owner}/{repo}"
    updated = get_agent_board_store().update_for_user(
        project_id,
        user_id,
        gitea_repo=repo_value,
        gitea_host=base_url,
    )
    if updated is None:
        raise HTTPException(404, "项目不存在")
    return {
        **asdict(updated),
        "repo_owner": owner,
        "repo_name": repo,
        "repo_created": created,
        "include_files_committed": include_count,
        "default_branch": branch,
        "branch_protection": {
            "direct_push_disabled": not bool(protection.get("enable_push")),
            "force_push_disabled": not bool(protection.get("enable_force_push")),
            "push_whitelist_empty": not any(
                protection.get(key)
                for key in (
                    "push_whitelist_usernames",
                    "push_whitelist_teams",
                    "push_whitelist_deploy_keys",
                )
            ),
        },
    }


@router.get("/projects/{project_id}/export-git")
async def export_project_git(
    project_id: int,
    user_id: str = Depends(get_current_user_id),
    user_db: UserDB = Depends(get_user_db),
):
    """通过 Gitea API 下载项目仓库 zip（仅 git 跟踪的文件）。"""
    project = _get_project_or_404(project_id, user_id)
    if not project.gitea_repo.strip():
        raise HTTPException(400, "项目未绑定代码仓库")
    await _warm_gitea_cred(user_id, user_db=user_db)
    base_url = _gitea_base_url(user_id, user_db)
    token = _gitea_token(user_id, user_db)
    if not base_url or not token:
        raise HTTPException(400, "缺少 Gitea 配置")
    owner, repo = _repo_owner_name(project)
    repo_payload = await _gitea_get_repo_or_none(base_url, token, owner, repo)
    if repo_payload is None:
        raise HTTPException(404, f"Gitea 仓库不存在: {owner}/{repo}")
    branch = str(repo_payload.get("default_branch") or "main")

    archive_url = f"{base_url}/api/v1/repos/{quote(owner)}/{quote(repo)}/archive/{quote(branch)}.zip"
    async with httpx.AsyncClient(timeout=60.0) as client:
        resp = await client.get(archive_url, headers=_headers(token), follow_redirects=True)
    if resp.status_code >= 400:
        raise _api_error(resp)

    from starlette.responses import Response

    filename = f"{repo}.zip"
    return Response(
        content=resp.content,
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


def _pr_payload(raw: Any, task: AgentBoardTask | None) -> dict:
    head = raw.get("head") or {}
    base = raw.get("base") or {}
    user = raw.get("user") or {}
    merged = bool(raw.get("merged")) or bool(raw.get("merged_at"))
    return {
        "number": raw.get("number") or raw.get("index"),
        "title": raw.get("title") or "",
        "state": "merged" if merged else raw.get("state", ""),
        "url": raw.get("html_url") or raw.get("url") or "",
        "author": user.get("login") or user.get("username") or "",
        "head_branch": head.get("ref") or "",
        "base_branch": base.get("ref") or "",
        "mergeable": raw.get("mergeable"),
        "created_at": raw.get("created_at") or "",
        "updated_at": raw.get("updated_at") or "",
        "merged_at": raw.get("merged_at") or "",
        "task_id": task.id if task else None,
        "task_title": task.title if task else "",
        "task_status": task.status.value if task else "",
        "assignee_name": task.assignee_name if task else "",
    }


@router.get("/projects/{project_id}/pull-requests")
async def list_project_pull_requests(
    project_id: int,
    user_id: str = Depends(get_current_user_id),
    user_db: UserDB = Depends(get_user_db),
):
    project = _get_project_or_404(project_id, user_id)
    await _warm_gitea_cred(user_id, user_db=user_db)
    base_url = _gitea_base_url(user_id, user_db)
    token = _gitea_token(user_id, user_db)
    if not base_url or not token:
        raise HTTPException(400, "缺少 Gitea 访问配置")
    owner, repo = _repo_owner_name(project)
    repo_info = await _repo_data(base_url, token, owner, repo)
    prs = await _gitea_get(
        base_url,
        token,
        f"/api/v1/repos/{quote(owner)}/{quote(repo)}/pulls",
        params={"state": "all", "limit": 50, "sort": "recentupdate"},
    )
    task_map = _task_by_pr_number(project_id)
    items = [_pr_payload(item, task_map.get(item.get("number") or item.get("index"))) for item in prs]
    return {"items": items, "default_branch": repo_info.get("default_branch") or "main"}


@router.get("/projects/{project_id}/pull-requests/{number}/diff")
async def get_project_pull_request_diff(
    project_id: int,
    number: int,
    user_id: str = Depends(get_current_user_id),
    user_db: UserDB = Depends(get_user_db),
):
    project = _get_project_or_404(project_id, user_id)
    await _warm_gitea_cred(user_id, user_db=user_db)
    base_url = _gitea_base_url(user_id, user_db)
    token = _gitea_token(user_id, user_db)
    if not base_url or not token:
        raise HTTPException(400, "缺少 Gitea 访问配置")
    owner, repo = _repo_owner_name(project)
    diff = await _gitea_get(
        base_url,
        token,
        f"/api/v1/repos/{quote(owner)}/{quote(repo)}/pulls/{number}.diff",
        accept="text/plain",
    )
    return {"diff": diff}


@router.post("/projects/{project_id}/pull-requests/{number}/merge")
async def merge_project_pull_request(
    project_id: int,
    number: int,
    user_id: str = Depends(get_current_user_id),
    user_db: UserDB = Depends(get_user_db),
):
    project = _get_project_or_404(project_id, user_id)
    await _warm_gitea_cred(user_id, user_db=user_db)
    base_url = _gitea_base_url(user_id, user_db)
    token = _gitea_token(user_id, user_db)
    if not base_url or not token:
        raise HTTPException(400, "缺少 Gitea 访问配置")
    owner, repo = _repo_owner_name(project)
    repo_data = await _repo_data(base_url, token, owner, repo)
    default_branch = repo_data.get("default_branch") or "main"
    pr = await _gitea_get(base_url, token, f"/api/v1/repos/{quote(owner)}/{quote(repo)}/pulls/{number}")
    if pr.get("state") != "open":
        raise HTTPException(400, "只能合并待评审的拉取请求")
    if (pr.get("base") or {}).get("ref") != default_branch:
        raise HTTPException(400, f"只能合并到默认分支 {default_branch}")
    task = _task_by_pr_number(project_id).get(number)
    if task is None:
        raise HTTPException(400, "拉取请求未关联任务，不能在这里合并")
    if task.status != AgentBoardTaskStatus.REVIEW:
        raise HTTPException(400, "只有审核中的任务才能合并")
    if pr.get("mergeable") is False:
        raise HTTPException(409, "拉取请求当前不能自动合并，通常是和 main 有冲突。请让智能体先更新分支并解决冲突后再合并。")
    if pr.get("mergeable") is None:
        raise HTTPException(409, "Gitea 还在计算这个拉取请求是否可合并，请稍后重试。")
    protection = await _gitea_get(
        base_url,
        token,
        f"/api/v1/repos/{quote(owner)}/{quote(repo)}/branch_protections/{quote(default_branch)}",
    )
    if not _branch_protection_allows_only_pr(protection):
        raise HTTPException(400, "默认分支保护未满足要求，已阻止合并")
    merged = await _merge_pull_request_with_retry(base_url, token, owner, repo, number)
    updated_task = get_agent_board_store().update_task(
        task.id,
        project_id,
        status=AgentBoardTaskStatus.DONE,
    )
    repo_url = _repo_clone_url(project, base_url)
    repo_sync = await sync_repo_to_dir(repo_url, _project_root(project, user_id), env=_git_auth_env(repo_url, token)) if repo_url else {}
    return {"ok": True, "merged": merged, "task": asdict(updated_task) if updated_task else None, **repo_sync}

"""会话沙盒内 solution 的发布路由（薄代理）。

与 ``skill_data.py`` 的 ``skill-publish`` 对称：把会话工作区里的一个 solution 目录打成
zip，附带用户的 registry 鉴权，转发到 skill_registry 的 ``POST /api/solutions/{org}/{name}``。

之所以经 blade-agent 中转而不是 CLI 直连 registry：solution 文件在会话沙盒里，且 registry
的写权限 PAT 由 blade-agent 端持有/签发（沙盒只有 blade-agent token）——与 ``blade skill
publish`` / ``blade resource`` / ``blade deploy`` 同一套代理模式。

**校验完全交给 registry**：上传接口解包后跑权威校验，失败时 400 整批返回中文问题清单，本端
原样透传，不在这里重复实现校验规则。

CLI 入口：``blade solution publish``（见 cli/internal/cmd/solution.go）。
"""

from __future__ import annotations

import logging
from pathlib import Path

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from blade_agent.host.solutions import (
    SolutionPackError,
    pack_solution_archive,
    read_solution_id,
)
from blade_agent.host.skills.registry_url import normalized_registry_url, registry_enabled
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_current_auth, get_engine

from .sessions import _get_owned_session
from .skill_data import _build_registry_auth_headers

router = APIRouter(prefix="/api/sessions", tags=["sessions"])

log = logging.getLogger(__name__)

_UPLOAD_TIMEOUT = httpx.Timeout(120)


class SolutionPublishRequest(BaseModel):
    org: str
    name: str | None = None
    path: str | None = None
    overwrite: bool = False


def _resolve_solution_dir(sandbox: Path, path: str | None) -> Path:
    """在会话沙盒里定位待发布的 solution 目录，并防止路径越界。

    - 显式 ``path``：以 ``sandbox/path`` 为准。
    - 缺省：沙盒根含 solution.yaml 则用根；否则在一级子目录里找唯一含 solution.yaml 的目录。
    """
    if path:
        target = (sandbox / path).resolve()
        if not (target == sandbox or target.is_relative_to(sandbox)):
            raise HTTPException(400, "path 越界，必须指向会话工作区内的目录")
        if not (target / "solution.yaml").is_file():
            raise HTTPException(400, f"{path} 下没有 solution.yaml，不是 solution 目录")
        return target

    if (sandbox / "solution.yaml").is_file():
        return sandbox
    candidates = [
        child
        for child in sorted(sandbox.iterdir())
        if child.is_dir() and (child / "solution.yaml").is_file()
    ]
    if not candidates:
        raise HTTPException(
            400, "工作区里没找到 solution.yaml，请用 path 指定 solution 目录"
        )
    if len(candidates) > 1:
        names = "、".join(c.name for c in candidates)
        raise HTTPException(400, f"工作区里有多个 solution（{names}），请用 path 指定要发布的那个")
    return candidates[0]


@router.post("/{session_id}/solution-publish")
async def solution_publish(
    session_id: str,
    body: SolutionPublishRequest,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
) -> dict:
    """把会话工作区里的 solution 打包转发到 skill_registry 发布。"""
    org = (body.org or "").strip()
    if not org:
        raise HTTPException(400, "org 不能为空")

    registry_url = normalized_registry_url()
    if not registry_enabled(registry_url):
        raise HTTPException(503, "skill registry 未启用")

    engine = get_engine()
    _get_owned_session(engine, session_id, auth_user.user_id)
    sandbox = engine.get_session_sandbox(session_id).resolve()
    solution_dir = _resolve_solution_dir(sandbox, body.path)

    name = (body.name or "").strip() or read_solution_id(solution_dir) or solution_dir.name

    try:
        zip_bytes = pack_solution_archive(solution_dir)
    except SolutionPackError as exc:
        raise HTTPException(400, str(exc)) from exc

    headers = _build_registry_auth_headers(auth_user)
    try:
        async with httpx.AsyncClient(timeout=_UPLOAD_TIMEOUT) as client:
            resp = await client.post(
                f"{registry_url}/api/solutions/{org}/{name}",
                headers=headers,
                params={"overwrite": str(body.overwrite).lower()},
                files={"file": (f"{name}.zip", zip_bytes, "application/zip")},
            )
            resp.raise_for_status()
            upload_result = resp.json()
    except httpx.HTTPStatusError as exc:
        if auth_user.auth_type != "casdoor" and exc.response.status_code in {401, 403}:
            raise HTTPException(
                409, "发布解决方案需要 Casdoor 登录（registry 鉴权已启用）"
            ) from exc
        # registry 的校验失败（400，含完整中文问题清单）等错误原样透传给智能体。
        detail = exc.response.text or "上传失败"
        raise HTTPException(exc.response.status_code, detail) from exc
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(502, f"发布解决方案失败：{exc}") from exc

    registry_id = str(upload_result.get("id") or f"{org}/{name}")
    return {
        "success": True,
        "registry_id": registry_id,
        "open_url": f"/open-solution?id={registry_id}",
        "upload_result": upload_result,
    }

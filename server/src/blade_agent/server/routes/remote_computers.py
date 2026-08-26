"""会话可以操作哪些远程电脑（REST）。

本期只覆盖"看得见、选得上"：列表、单台详情、启动/停止。执行命令与文件操作在后续 PR。

列表与详情一律查库，不做实时探测——电脑离线时也要能照常返回，否则智能体连"它离线了"
这个结论都拿不到。
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from blade_agent.server import deps
from blade_agent.server.daemon_store import DaemonInstance, DaemonStore
from blade_agent.server.session_computer_store import (
    AmbiguousComputerRef,
    SessionComputerStore,
    SessionComputerView,
    build_views,
    primary_daemon_id,
    resolve_computer,
    safe_label,
)

from .sessions_helpers import _get_owned_session

router = APIRouter(prefix="/api/sessions/{session_id}/computers", tags=["computers"])


class ComputerResponse(BaseModel):
    id: str
    label: str
    hostname: str | None = None
    os: str | None = None
    arch: str | None = None
    home: str | None = None
    workspace: str | None = None
    blade_home: str | None = None
    allowed_paths: list[str] = []
    agent_runtimes: list[dict] = []
    daemon_version: str | None = None
    created_at: str
    last_seen_at: str | None = None
    online: bool
    enabled: bool
    is_primary: bool


class ComputerListResponse(BaseModel):
    computers: list[ComputerResponse]


class SetEnabledRequest(BaseModel):
    enabled: bool


def _to_response(view: SessionComputerView) -> ComputerResponse:
    return ComputerResponse(**view.__dict__)


def _views(
    session_id: str,
    user_id: str,
    daemon_store: DaemonStore,
    computer_store: SessionComputerStore,
    runtime_index,  # noqa: ANN001
) -> list[SessionComputerView]:
    return build_views(
        daemon_store.list_instances(user_id),
        computer_store.links(session_id),
        primary_id=primary_daemon_id(runtime_index.get(session_id)),
    )


def _resolve_or_404(
    instances: list[DaemonInstance], computer_ref: str
) -> DaemonInstance:
    try:
        instance = resolve_computer(instances, computer_ref)
    except AmbiguousComputerRef as exc:
        ids = "、".join(candidate.id for candidate in exc.candidates)
        raise HTTPException(
            409,
            f"有 {len(exc.candidates)} 台电脑都叫「{safe_label(exc.ref)}」，请改用 id 指定：{ids}",
        ) from exc
    if instance is None:
        raise HTTPException(
            404,
            f"找不到电脑「{safe_label(computer_ref)}」，用 blade remote-computer list 看可用的名字，"
            "或用 --json 看 id",
        )
    return instance


@router.get("")
def list_computers(
    session_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    daemon_store: DaemonStore = Depends(deps.get_daemon_store),
    computer_store: SessionComputerStore = Depends(deps.get_session_computer_store),
    runtime_index=Depends(deps.get_session_runtime_index),  # noqa: ANN001
    engine=Depends(deps.get_engine),  # noqa: ANN001
) -> ComputerListResponse:
    _get_owned_session(engine, session_id, user_id)
    views = _views(session_id, user_id, daemon_store, computer_store, runtime_index)
    return ComputerListResponse(computers=[_to_response(view) for view in views])


@router.get("/{computer_ref}")
def get_computer(
    session_id: str,
    computer_ref: str,
    user_id: str = Depends(deps.get_current_user_id),
    daemon_store: DaemonStore = Depends(deps.get_daemon_store),
    computer_store: SessionComputerStore = Depends(deps.get_session_computer_store),
    runtime_index=Depends(deps.get_session_runtime_index),  # noqa: ANN001
    engine=Depends(deps.get_engine),  # noqa: ANN001
) -> ComputerResponse:
    _get_owned_session(engine, session_id, user_id)
    instances = daemon_store.list_instances(user_id)
    instance = _resolve_or_404(instances, computer_ref)
    views = build_views(
        [instance],
        computer_store.links(session_id),
        primary_id=primary_daemon_id(runtime_index.get(session_id)),
    )
    return _to_response(views[0])


@router.put("/{computer_ref}/enabled")
def set_computer_enabled(
    session_id: str,
    computer_ref: str,
    body: SetEnabledRequest,
    user_id: str = Depends(deps.get_current_user_id),
    daemon_store: DaemonStore = Depends(deps.get_daemon_store),
    computer_store: SessionComputerStore = Depends(deps.get_session_computer_store),
    runtime_index=Depends(deps.get_session_runtime_index),  # noqa: ANN001
    engine=Depends(deps.get_engine),  # noqa: ANN001
) -> ComputerResponse:
    """启动或停止一台电脑。只写库，不向远程机器发任何 RPC，离线时也能登记。"""
    _get_owned_session(engine, session_id, user_id)
    instances = daemon_store.list_instances(user_id)
    instance = _resolve_or_404(instances, computer_ref)
    primary_id = primary_daemon_id(runtime_index.get(session_id))

    if not body.enabled and primary_id is not None and instance.id == primary_id:
        raise HTTPException(
            409,
            f"「{safe_label(instance.label)}」是本次会话所在的电脑，"
            "停用它等于拆掉会话自己的工作目录",
        )

    computer_store.set_enabled(session_id, instance.id, user_id, body.enabled)
    views = build_views(
        [instance], computer_store.links(session_id), primary_id=primary_id
    )
    return _to_response(views[0])

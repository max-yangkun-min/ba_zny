"""REST routes for daemon management.

密钥管理（单 key）+ 实例列表（只读，daemon 自动注册）+ 改名 + 下载。
"""

from __future__ import annotations

from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import FileResponse
from pydantic import BaseModel

from blade_agent.server import deps
from blade_agent.server.daemon_store import DaemonStore
from blade_agent.server.daemon_registry import DaemonRegistry

router = APIRouter(prefix="/api/daemon", tags=["daemon"])


# --------------- models ---------------

class KeyResponse(BaseModel):
    key: str | None


class DaemonInstanceResponse(BaseModel):
    id: str
    machine_id: str
    label: str
    hostname: str | None = None
    os: str | None = None
    arch: str | None = None
    blade_home: str | None = None
    workspace: str | None = None
    online: bool = False
    allowed_paths: list[str]
    created_at: str
    last_seen_at: str | None = None


class DaemonListResponse(BaseModel):
    key: str | None
    instances: list[DaemonInstanceResponse]


class UpdateInstanceRequest(BaseModel):
    label: str | None = None
    allowed_paths: list[str] | None = None


# --------------- helpers ---------------

def _to_response(inst, registry: DaemonRegistry) -> DaemonInstanceResponse:  # noqa: ANN001
    conn = registry.get(inst.id)
    return DaemonInstanceResponse(
        id=inst.id,
        machine_id=inst.machine_id,
        label=inst.label,
        hostname=conn.hostname if conn else inst.hostname,
        os=inst.os,
        arch=inst.arch,
        blade_home=conn.blade_home if conn else inst.blade_home,
        workspace=conn.workspace if conn else inst.workspace,
        online=conn is not None,
        allowed_paths=inst.allowed_paths,
        created_at=inst.created_at,
        last_seen_at=inst.last_seen_at,
    )


# --------------- 密钥 ---------------

@router.post("/key")
async def generate_key(
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> KeyResponse:
    key = store.generate_key(user_id)
    await registry.disconnect_user_daemons(user_id, reason="daemon key rotated")
    return KeyResponse(key=key)


@router.delete("/key", status_code=204)
async def revoke_key(
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> None:
    store.revoke_key(user_id)
    await registry.disconnect_user_daemons(user_id, reason="daemon key revoked")


# --------------- 实例列表 + 修改 ---------------

@router.get("/instances")
def list_instances(
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> DaemonListResponse:
    key = store.get_key(user_id)
    instances = store.list_instances(user_id)
    return DaemonListResponse(
        key=key if key else None,
        instances=[_to_response(inst, registry) for inst in instances],
    )


@router.patch("/instances/{instance_id}")
async def update_instance(
    instance_id: str,
    body: UpdateInstanceRequest,
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> DaemonInstanceResponse:
    inst = store.get_instance(instance_id)
    if inst is None or inst.user_id != user_id:
        raise HTTPException(404, "daemon instance not found")

    if body.label is not None:
        store.update_label(instance_id, user_id, body.label)

    if body.allowed_paths is not None:
        store.update_allowed_paths(instance_id, user_id, body.allowed_paths)
        await registry.send_config_update(instance_id, body.allowed_paths)

    updated = store.get_instance(instance_id)
    if updated is None:
        raise HTTPException(404, "daemon instance not found")
    return _to_response(updated, registry)


@router.delete("/instances/{instance_id}", status_code=204)
def delete_instance(
    instance_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    store: DaemonStore = Depends(deps.get_daemon_store),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> None:
    if registry.is_online(instance_id):
        raise HTTPException(409, "daemon 在线时不能删除，请先停止 daemon 进程")
    if not store.delete_instance(instance_id, user_id):
        raise HTTPException(404, "daemon instance not found")


# --------------- 下载 ---------------

def _cli_dist_dir() -> Path:
    return Path(__file__).resolve().parents[5] / "builtin" / "clis" / "blade-cli" / "dist"


_PLATFORM_MAP = {
    "darwin-arm64": ("darwin-arm64/blade", "blade"),
    "darwin-amd64": ("darwin-amd64/blade", "blade"),
    "darwin-x86_64": ("darwin-amd64/blade", "blade"),
    "linux-arm64": ("linux-arm64/blade", "blade"),
    "linux-amd64": ("linux-amd64/blade", "blade"),
    "linux-x86_64": ("linux-amd64/blade", "blade"),
    "windows-amd64": ("windows-amd64/blade.exe", "blade.exe"),
    "windows-x86_64": ("windows-amd64/blade.exe", "blade.exe"),
    "windows-arm64": ("windows-arm64/blade.exe", "blade.exe"),
}


@router.get("/download/{platform}")
def download_daemon_binary(platform: str) -> FileResponse:
    entry = _PLATFORM_MAP.get(platform)
    if entry is None:
        raise HTTPException(404, f"unsupported platform: {platform}")
    rel_path, filename = entry
    bin_path = _cli_dist_dir() / rel_path
    if not bin_path.is_file():
        raise HTTPException(
            404,
            f"binary not built for {platform}, "
            f"run: cd builtin/clis/blade-cli && make build-daemon",
        )
    return FileResponse(
        bin_path,
        media_type="application/octet-stream",
        filename=filename,
    )

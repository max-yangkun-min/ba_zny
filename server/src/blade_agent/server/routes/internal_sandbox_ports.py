"""Service-authenticated internal route for explicit user sandbox port release.

Called by Blade OS, OAuth deletion relays, or maintenance tooling when a user
is permanently deleted or explicitly retired. Releases BA's sandbox_port_pool
block(s) and asks BSS/BOS to revoke the user's persisted preview port allowance.
"""

from __future__ import annotations

import hmac
import os
import re

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from blade_agent.host._engine_runtime import UserHomeUnavailableError
from blade_agent.server import deps, service_auth
from blade_agent.services.sandbox_port_reclaimer import release_user_sandbox_ports

router = APIRouter(prefix="/internal/sandbox-ports", include_in_schema=False)

_SAFE_USER_ID = re.compile(r"^[A-Za-z0-9._-]{1,128}$")


class ReleaseSandboxPortsRequest(BaseModel):
    all_hosts: bool = True
    revoke_bss: bool = True


async def _require_internal_port_auth(request: Request) -> None:
    """Accept either the shared platform service token or the internal runner key."""
    header = request.headers.get("Authorization", "")
    prefix = "Bearer "
    if not header.startswith(prefix):
        raise HTTPException(status_code=401, detail="Service authentication required")
    presented = header[len(prefix) :].strip()
    os_token = os.environ.get("BLADE_OS_SERVICE_TOKEN", "").strip()
    if os_token and hmac.compare_digest(presented, os_token):
        return
    await service_auth.require_service_auth(request)


@router.post(
    "/users/{user_id}/release",
    dependencies=[Depends(_require_internal_port_auth)],
)
async def release_user_ports(
    user_id: str,
    body: ReleaseSandboxPortsRequest | None = None,
) -> dict[str, object]:
    if not _SAFE_USER_ID.fullmatch(user_id) or user_id in {".", ".."}:
        raise HTTPException(status_code=400, detail="invalid user_id")
    payload = body or ReleaseSandboxPortsRequest()
    port_pool = deps.get_sandbox_port_pool()
    engine = deps.get_engine()
    try:
        released, bss_revoked = await release_user_sandbox_ports(
            port_pool,
            engine._workspace,
            user_id,
            resolve_subject=engine._sandbox_subject_for_user,
            all_hosts=payload.all_hosts,
            revoke_bss=payload.revoke_bss,
        )
    except UserHomeUnavailableError as exc:
        raise HTTPException(409, str(exc)) from exc
    return {
        "userId": user_id,
        "releasedPorts": released,
        "bssRevoked": bss_revoked,
    }

"""Service-authenticated entry for the administrator model configuration.

Go owns the public ``/api/admin/model-config`` routes and performs the
authentication and administrator gate. These handlers stay in Python because the
configuration model and the dialect-derived effective values belong here, so Go
relays to this module instead of re-deriving them.

Instead of re-registering the handlers with different dependencies (which cannot
replace the ``_require_admin`` dependency already baked into each route), this
module authenticates the request from the identity Go forwards and stores it where
``deps.get_current_auth`` reads it. Every original dependency then keeps working
unchanged, including the handlers that read the caller's per-user model PAT.
"""

from __future__ import annotations

from contextvars import ContextVar

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.routing import APIRoute

from blade_agent.server import deps, service_auth
from blade_agent.server.auth import AuthenticatedUser, resolve_admin

INTERNAL_ADMIN_MODEL_CONFIG = "/internal/runner/admin-model-config"

# Go forwards the identity it already verified. The user id is mandatory so a
# service caller cannot silently act as an anonymous administrator.
USER_HEADER = "X-Blade-User-ID"
EMAIL_HEADER = "X-Blade-User-Email"
ADMIN_HEADER = "X-Blade-Platform-Admin"
ROLE_HEADER = "X-Blade-User-Role"
ROLES_HEADER = "X-Blade-User-Roles"

_forwarded: ContextVar[AuthenticatedUser | None] = ContextVar(
    "forwarded_admin", default=None
)


def forwarded_admin() -> AuthenticatedUser | None:
    """The identity Go verified for the request in flight, if any."""
    return _forwarded.get()


async def require_forwarded_admin(request: Request) -> None:
    """Rebuild the administrator identity Go verified for this request.

    ``require_service_auth`` already proved the caller is the gateway. This still
    repeats the administrator check locally rather than trusting Go's verdict:
    a bug in the relay must not widen access.
    """
    user_id = (request.headers.get(USER_HEADER) or "").strip()
    if not user_id:
        raise HTTPException(status_code=401, detail="缺少调用者身份")
    claims: dict[str, object] = {}
    email = (request.headers.get(EMAIL_HEADER) or "").strip()
    if email:
        claims["email"] = email
    # Rebuild every administration signal, not just is_admin. A role-granted
    # administrator has no user_admins row, so an email-only identity would fail
    # the local check below even though Go admitted the same caller.
    admin = (request.headers.get(ADMIN_HEADER) or "").strip().lower()
    if admin in ("true", "false"):
        claims["is_admin"] = admin == "true"
    role = (request.headers.get(ROLE_HEADER) or "").strip()
    if role:
        claims["role"] = role
    roles = (request.headers.get(ROLES_HEADER) or "").strip()
    if roles:
        claims["roles"] = [item for item in roles.split(",") if item]
    auth = AuthenticatedUser(
        user_id=user_id,
        username=email or user_id,
        avatar_url=None,
        token="",
        claims=claims,
    )
    if not resolve_admin(deps.get_user_db(), auth):
        raise HTTPException(status_code=403, detail="需要管理员权限")
    _forwarded.set(auth)


def build_router(model_config_router: APIRouter, probe_router: APIRouter) -> APIRouter:
    """Mount both public routers behind the service-authenticated prefix.

    The prefix is stripped before matching, so each route keeps the exact path it
    was registered with (including the bare, slashless ``GET`` and ``POST``).
    """
    internal = APIRouter(prefix=INTERNAL_ADMIN_MODEL_CONFIG, include_in_schema=False)
    for source in (model_config_router, probe_router):
        for route in source.routes:
            if not isinstance(route, APIRoute):
                continue
            internal.add_api_route(
                route.path,
                route.endpoint,
                methods=list(route.methods or []),
                response_model=route.response_model,
                status_code=route.status_code,
                dependencies=[
                    Depends(service_auth.require_service_auth),
                    Depends(require_forwarded_admin),
                ],
                name=route.name,
                include_in_schema=False,
            )
    return internal

"""User-level model configuration.

The handlers are the administrator's own route functions, mounted a second time
under ``/api/users/me/model-config``. Two dependencies are swapped:

- ``get_model_config_auth``: the administrator gate becomes the caller.
- ``get_model_config_scope``: the platform-wide owner becomes the caller.

``FastAPI.dependency_overrides`` cannot be set per route, and ``include_router``
replaces a router's override provider with the application's. The user surface
therefore mounts a sub-application that carries its own overrides, which is the
supported way to express "these handlers resolve dependencies differently".

Two behaviours deliberately differ from the administrator surface:

- Administrator-only paths are not mounted at all: the platform default model,
  the shared service connection and provider sync.
- Saving writes the caller's settings without calling into the engine.
  ``_save_and_apply`` mutates the process-wide provider snapshot, which a user's
  providers must never replace.
"""

from __future__ import annotations

import functools
from typing import Any

from fastapi import Depends, FastAPI, HTTPException
from fastapi.responses import RedirectResponse
from fastapi.routing import APIRoute

from blade_agent.server import deps, personal_models
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.runtime_model_config import RuntimeModelSettingsStore

from .admin_model_config import (
    ADMIN_MODEL_CONFIG_PREFIX,
    ModelConfigScope,
    get_model_config_auth,
    get_model_config_scope,
)

USER_MODEL_CONFIG_PREFIX = "/api/users/me/model-config"

# These handlers send a request to whatever address the caller puts in the body,
# so on the user surface they are only reachable once the same destination policy
# that guards a stored credential has accepted that address.
_GUARDED_SUFFIXES = ("/candidates", "/test")

# Suffixes, relative to the administrator prefix, that only address the
# platform-wide configuration. The bare collection ("") is intentionally absent:
# users read their own collection there.
_UNAVAILABLE_SUFFIXES = (
    "/default",
    "/default/clear",
    "/default/reset",
    "/service",
    "/providers/sync",
    "/providers/sync-all",
    "/providers/{provider_id}/sync",
)


def get_user_auth(auth: AuthenticatedUser = Depends(deps.get_current_auth)) -> AuthenticatedUser:
    if not auth.user_id:
        raise HTTPException(status_code=401, detail="请先登录")
    return auth


def get_user_scope(auth: AuthenticatedUser = Depends(get_user_auth)) -> ModelConfigScope:
    return ModelConfigScope(auth.user_id)


def get_user_model_config_store(
    scope: ModelConfigScope = Depends(get_user_scope),
    platform_store: RuntimeModelSettingsStore = Depends(deps.get_runtime_model_config_store),
) -> RuntimeModelSettingsStore:
    return platform_store if platform_store.owner == scope.owner else platform_store.bound_to(scope.owner)


def build_user_app(model_config_router, probe_router) -> FastAPI:
    """The user-facing surface, ready to mount on the application."""
    app = FastAPI(
        title="user-model-config",
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        include_in_schema=True,
    )
    app.dependency_overrides[get_model_config_auth] = get_user_auth
    app.dependency_overrides[get_model_config_scope] = get_user_scope

    for source in (model_config_router, probe_router):
        for route in source.routes:
            if not isinstance(route, APIRoute) or _is_unavailable(route.path):
                continue
            # A mounted sub-application matches its root only at "/". Registering
            # "" there made the collection unreachable: Starlette redirected
            # /model-config to /model-config/ and then answered 404.
            path = route.path.removeprefix(ADMIN_MODEL_CONFIG_PREFIX) or "/"
            app.add_api_route(
                path,
                _guarded(path, route.endpoint),
                # Replacing the endpoint rather than adding a dependency keeps
                # the reused handler's own signature intact.
                methods=list(route.methods or []),
                response_model=route.response_model,
                status_code=route.status_code,
                name="user_" + route.name,
                dependencies=[Depends(get_user_auth)],
            )
    return app


def _guarded(path: str, endpoint: Any) -> Any:
    """Refuse draft service addresses that point at the platform itself."""
    suffix = path.removeprefix(ADMIN_MODEL_CONFIG_PREFIX).rstrip("/")
    if suffix not in _GUARDED_SUFFIXES:
        return endpoint

    @functools.wraps(endpoint)
    async def guarded(body: Any, *args: Any, **kwargs: Any) -> Any:
        reason = personal_models.check_destination(getattr(body.service, "base_url", ""))
        if reason:
            raise HTTPException(status_code=422, detail=reason)
        return await endpoint(body, *args, **kwargs)

    return guarded


def _is_unavailable(path: str) -> bool:
    """True when a route addresses the platform-wide configuration only."""
    suffix = path.removeprefix(ADMIN_MODEL_CONFIG_PREFIX).rstrip("/")
    return any(suffix == item or suffix.startswith(item + "/") for item in _UNAVAILABLE_SUFFIXES)


async def collection_redirect() -> "RedirectResponse":
    """Point the slashless collection path at the mounted sub-application root.

    ``app.mount`` only matches the "/"-suffixed form, and the application's later
    ``/api/{full_path:path}`` catch-all matches the slashless one first, answering
    404. 307 keeps the method and body: a 301 would turn the model-creation POST
    into a GET.
    """
    return RedirectResponse(url=USER_MODEL_CONFIG_PREFIX + "/", status_code=307)

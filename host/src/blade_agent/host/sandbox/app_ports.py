"""Explicit BSS preview app-port revocation and read-only sandbox lookup."""

from __future__ import annotations

import logging
import os
from collections.abc import Sequence
from typing import Literal
from urllib.parse import quote, urlsplit

import grpc
import httpx

from .blocking_io import sandbox_support_to_thread

logger = logging.getLogger(__name__)

DEFAULT_APP_PORT_START = 21000
DEFAULT_APP_PORT_END = 25000
_MIN_CONFIGURABLE_PORT = 1024
_MAX_CONFIGURABLE_PORT = 65535
_REVOKE_TIMEOUT_SECONDS = 5.0
_LOOKUP_TIMEOUT_SECONDS = 5.0

SandboxPresence = Literal["exists", "absent", "unknown"]


def configured_app_port_range() -> tuple[int, int]:
    """Return the configured inclusive sandbox preview port range."""
    raw_start = os.environ.get("BLADE_SANDBOX_PORT_POOL_START", "").strip()
    raw_end = os.environ.get("BLADE_SANDBOX_PORT_POOL_END", "").strip()
    start = int(raw_start) if raw_start else DEFAULT_APP_PORT_START
    end = int(raw_end) if raw_end else DEFAULT_APP_PORT_END
    if not (_MIN_CONFIGURABLE_PORT <= start <= end <= _MAX_CONFIGURABLE_PORT):
        raise ValueError(f"invalid sandbox port pool range {start}-{end}")
    return start, end


def _revoke_endpoint(user_id: str) -> tuple[str, dict[str, str]] | None:
    cluster_base = os.environ.get("BLADE_SANDBOX_CLUSTER_URL", "").strip().rstrip("/")
    if cluster_base:
        token = os.environ.get("BLADE_OS_SERVICE_TOKEN", "").strip()
        if not token:
            logger.warning("skip BSS app-port revoke: BLADE_OS_SERVICE_TOKEN is empty")
            return None
        url = f"{cluster_base}/api/v1/sandbox-cluster/users/{quote(user_id, safe='')}/revoke-app-ports"
        return url, {"Authorization": f"Bearer {token}"}

    panel = os.environ.get("BLADE_SERVICE_SANDBOX_PANEL_URL", "").strip().rstrip("/")
    if not panel:
        grpc_target = os.environ.get("BLADE_SERVICE_SANDBOX_URL", "").strip()
        if grpc_target:
            parsed = urlsplit(grpc_target if "://" in grpc_target else "//" + grpc_target)
            if parsed.hostname:
                host = f"[{parsed.hostname}]" if ":" in parsed.hostname else parsed.hostname
                panel = f"http://{host}:9092"
    if not panel:
        return None
    token = os.environ.get("BLADE_SANDBOX_SERVICE_TOKEN", "").strip()
    if not token:
        logger.warning("skip BSS app-port revoke: BLADE_SANDBOX_SERVICE_TOKEN is empty")
        return None
    url = f"{panel}/api/users/{quote(user_id, safe='')}/revoke-app-ports"
    return url, {"Authorization": f"Bearer {token}"}


def revoke_user_app_ports(
    user_id: str,
    ports: Sequence[int] | None = None,
    *,
    raise_on_error: bool = False,
) -> bool:
    """Explicitly ask BSS/BOS to revoke a user's persisted preview port allowances."""
    user_id = user_id.strip()
    if not user_id:
        return False
    target = _revoke_endpoint(user_id)
    if target is None:
        return False
    url, headers = target
    payload: dict[str, object] = {}
    if ports:
        payload["ports"] = [int(p) for p in ports]
    try:
        ssl_context = httpx.create_ssl_context(trust_env=True)
        with httpx.Client(
            timeout=_REVOKE_TIMEOUT_SECONDS, trust_env=False, verify=ssl_context
        ) as client:
            response = client.post(url, json=payload, headers=headers)
        if response.status_code == 200:
            return True
        if response.status_code == 404:
            logger.warning(
                "BSS app-port revoke endpoint not available (404) for user %s", user_id
            )
            return False
        response.raise_for_status()
        return True
    except Exception:
        if raise_on_error:
            raise
        logger.warning("BSS app-port revoke failed for user %s", user_id, exc_info=True)
        return False


async def revoke_user_app_ports_async(
    user_id: str,
    ports: Sequence[int] | None = None,
    *,
    raise_on_error: bool = False,
) -> bool:
    return await sandbox_support_to_thread(
        revoke_user_app_ports, user_id, ports, raise_on_error=raise_on_error
    )


def _resolve_existing_placement_sync(
    user_id: str, base: str, token: str
) -> tuple[SandboxPresence, tuple[str, str] | None]:
    ssl_context = httpx.create_ssl_context(trust_env=True)
    with httpx.Client(
        timeout=_LOOKUP_TIMEOUT_SECONDS, trust_env=False, verify=ssl_context
    ) as client:
        response = client.post(
            f"{base}/api/v1/sandbox-cluster/resolve",
            json={"user_id": user_id, "allocate": False},
            headers={"Authorization": f"Bearer {token}"},
        )
    if response.status_code == 404:
        return "absent", None
    if response.status_code != 200:
        return "unknown", None
    data = response.json()
    endpoint = str(data.get("grpcEndpoint") or "").strip()
    service_token = str(data.get("serviceToken") or "").strip()
    if not endpoint or not service_token:
        return "unknown", None
    return "exists", (endpoint, service_token)


async def lookup_existing_sandbox_status(user_id: str) -> SandboxPresence:
    """Check whether BSS still has a default sandbox container for user_id without starting one.

    Returns:
      - ``"absent"`` only when BSS authoritatively confirms there is no placement
        or no default sandbox container for ``user_id``.
      - ``"exists"`` when a container exists (running, stopped, or created).
      - ``"unknown"`` on any configuration gap or transient failure (fail-safe).
    """
    user_id = user_id.strip()
    if not user_id:
        return "unknown"

    cluster_base = os.environ.get("BLADE_SANDBOX_CLUSTER_URL", "").strip().rstrip("/")
    grpc_target: str | None = None
    grpc_token: str | None = None

    if cluster_base:
        token = os.environ.get("BLADE_OS_SERVICE_TOKEN", "").strip()
        if not token:
            return "unknown"
        try:
            status, node_info = await sandbox_support_to_thread(
                _resolve_existing_placement_sync, user_id, cluster_base, token
            )
        except Exception:
            logger.debug("cluster placement lookup failed for %s", user_id, exc_info=True)
            return "unknown"
        if status != "exists" or node_info is None:
            return status
        grpc_target, grpc_token = node_info
    else:
        grpc_target = os.environ.get("BLADE_SERVICE_SANDBOX_URL", "").strip()
        grpc_token = os.environ.get("BLADE_SANDBOX_SERVICE_TOKEN", "").strip()
        if not grpc_target or not grpc_token:
            return "unknown"

    from ._blade_sandbox_client import BladeSandboxGrpcClient

    client = BladeSandboxGrpcClient(grpc_target, grpc_token)
    try:
        state = await client.lookup(user_id=user_id, sandbox_type="default")
        return "exists" if state is not None else "absent"
    except grpc.RpcError as exc:
        if exc.code() == grpc.StatusCode.NOT_FOUND:
            return "absent"
        logger.debug("BSS lookup failed for %s: %s", user_id, exc.code())
        return "unknown"
    except Exception:
        logger.debug("BSS lookup failed for %s", user_id, exc_info=True)
        return "unknown"
    finally:
        await client.close()

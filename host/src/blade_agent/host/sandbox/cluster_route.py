"""Resolve a user's durable BSS placement before constructing any sandbox client."""

from __future__ import annotations

import os
import threading
import time
from dataclasses import dataclass
from collections import OrderedDict
from concurrent.futures import Future

import httpx


class SandboxCapacityUnavailable(httpx.HTTPStatusError):
    """The control service explicitly refused a new placement for capacity."""


@dataclass(frozen=True)
class SandboxRoute:
    node_id: str
    generation: int
    grpc_endpoint: str
    panel_endpoint: str
    publish_host: str
    service_token: str


_lock = threading.Lock()
_cache: OrderedDict[str, tuple[float, SandboxRoute]] = OrderedDict()
_CACHE_MAX_ENTRIES = 4096
_LOOKUP_TIMEOUT_SECONDS = 5.0
_inflight: dict[str, Future[SandboxRoute]] = {}


def _new_control_client() -> httpx.Client:
    # Preserve the existing CA trust configuration while disabling only proxy lookup.
    return httpx.Client(timeout=_LOOKUP_TIMEOUT_SECONDS, trust_env=False, verify=httpx.create_ssl_context(trust_env=True))


_client = _new_control_client()
_CACHE_SECONDS = 2.0



def invalidate_sandbox_route(user_id: str) -> None:
    """Drop any cached placement route so the next resolve hits the control plane."""
    with _lock:
        _cache.pop(user_id, None)


def binding_is_current(user_id: str, route: SandboxRoute) -> bool:
    """Compare known bindings locally; TTL expiry is not an ownership change.

    The node checks actual ownership/runtime authority on data operations. A
    cache eviction cannot revoke a prepared instance, and this hot-path check
    must not add a control-plane request to every session operation.
    """
    with _lock:
        cached = _cache.get(user_id)
        return cached is None or cached[1].generation < route.generation or cached[1] == route


def _control_unavailable(exc: BaseException) -> bool:
    return isinstance(exc, httpx.TransportError) or (
        isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code >= 500
    )


def resolve_sandbox_route(user_id: str) -> SandboxRoute | None:
    """Return None only for the old single-node configuration.

    A previous binding can survive a control-plane outage; it is routing data,
    never permission to execute. The target node must still authorize it.
    Unknown users never fall back to the single-node configuration.
    """
    base = os.environ.get("BLADE_SANDBOX_CLUSTER_URL", "").strip().rstrip("/")
    if not base:
        return None
    token = os.environ.get("BLADE_OS_SERVICE_TOKEN", "").strip()
    if not token:
        raise RuntimeError("BSS cluster routing requires BLADE_OS_SERVICE_TOKEN")
    with _lock:
        now = time.monotonic()
        cached = _cache.get(user_id)
        if cached and cached[0] > now:
            return cached[1]
        pending = _inflight.get(user_id)
        leader = pending is None
        if pending is None:
            pending = Future()
            _inflight[user_id] = pending
    if not leader:
        # The producer owns HTTPX's per-operation timeout. A shorter total
        # wait budget could fail followers while the same request succeeds.
        return pending.result()
    try:
        try:
            route = _fetch_route(user_id, base, token)
        except (httpx.TransportError, httpx.HTTPStatusError) as exc:
            with _lock:
                retained = _cache.get(user_id)
            if not _control_unavailable(exc) or retained is None:
                raise
            # Preserve the original freshness timestamp. An outage does not
            # renew this route or grant authority, and never replays a command.
            pending.set_result(retained[1])
            return retained[1]
        with _lock:
            now = time.monotonic()
            previous = _cache.get(user_id)
            if previous and previous[1].generation > route.generation:
                route = previous[1]
            else:
                _cache.pop(user_id, None)
                _cache[user_id] = (now + _CACHE_SECONDS, route)
                while len(_cache) > _CACHE_MAX_ENTRIES:
                    _cache.popitem(last=False)
        pending.set_result(route)
        return route
    except BaseException as exc:
        pending.set_exception(exc)
        raise
    finally:
        with _lock:
            _inflight.pop(user_id, None)


def _fetch_route(user_id: str, base: str, token: str) -> SandboxRoute:
    response = _client.post(
        f"{base}/api/v1/sandbox-cluster/resolve",
        json={"user_id": user_id, "allocate": True},
        headers={"Authorization": f"Bearer {token}"},
    )
    if response.status_code == 503:
        try:
            detail = response.json().get("detail")
        except (ValueError, AttributeError):
            detail = None
        if detail == "no_ready_node_capacity":
            raise SandboxCapacityUnavailable("sandbox capacity unavailable", request=response.request, response=response)
    response.raise_for_status()
    data = response.json()
    route = SandboxRoute(
        node_id=data["nodeId"], generation=int(data["generation"]),
        grpc_endpoint=data["grpcEndpoint"], panel_endpoint=data["panelEndpoint"],
        publish_host=data["publishHost"],
        service_token=data["serviceToken"],
    )
    if not route.node_id or not route.grpc_endpoint or not route.panel_endpoint or not route.service_token:
        raise RuntimeError("BSS cluster returned an incomplete placement")
    return route

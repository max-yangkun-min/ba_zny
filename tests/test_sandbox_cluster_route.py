"""Cluster placement must be stable and fail closed across BA callers."""

from __future__ import annotations

from types import SimpleNamespace

import httpx
import pytest

from blade_agent.host.sandbox import cluster_route
from blade_agent.host.sandbox._bss_mirror import mirror_target


def test_cluster_route_caches_one_owner_and_uses_node_credential(monkeypatch):
    requests: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={
            "nodeId": "node-a", "generation": 1,
            "grpcEndpoint": "node-a:9090", "panelEndpoint": "http://node-a:9092",
            "publishHost": "node-a", "serviceToken": "node-a-secret",
        })

    monkeypatch.setenv("BLADE_SANDBOX_CLUSTER_URL", "http://os-internal")
    monkeypatch.setenv("BLADE_OS_SERVICE_TOKEN", "os-service-secret")
    monkeypatch.setattr(cluster_route, "_client", httpx.Client(transport=httpx.MockTransport(handler)))
    cluster_route._cache.clear()
    first = cluster_route.resolve_sandbox_route("oauth-user")
    second = cluster_route.resolve_sandbox_route("oauth-user")
    assert first == second
    assert first is not None and first.service_token == "node-a-secret"
    assert len(requests) == 1
    assert requests[0].headers["authorization"] == "Bearer os-service-secret"


def test_cluster_failure_never_falls_back_to_legacy_target(monkeypatch):
    monkeypatch.setenv("BLADE_SANDBOX_CLUSTER_URL", "http://os-internal")
    monkeypatch.setenv("BLADE_OS_SERVICE_TOKEN", "os-service-secret")
    monkeypatch.setenv("BLADE_SERVICE_SANDBOX_URL", "old-bss:9090")
    monkeypatch.setattr(
        cluster_route,
        "_client",
        httpx.Client(transport=httpx.MockTransport(lambda _: httpx.Response(503))),
    )
    cluster_route._cache.clear()
    with pytest.raises(httpx.HTTPStatusError):
        cluster_route.resolve_sandbox_route("unavailable-user")


def test_browser_mirror_uses_one_placement_for_url_and_credential(monkeypatch):
    calls = []

    def changing_route(user_id: str) -> cluster_route.SandboxRoute:
        calls.append(user_id)
        node = "a" if len(calls) == 1 else "b"
        return cluster_route.SandboxRoute(
            node_id=f"node-{node}", generation=len(calls),
            grpc_endpoint=f"node-{node}:9090",
            panel_endpoint=f"http://node-{node}:9092",
            publish_host=f"node-{node}", service_token=f"token-{node}",
        )

    monkeypatch.setattr(cluster_route, "resolve_sandbox_route", changing_route)
    base, headers = mirror_target("browser", "same-user")
    assert base == "http://node-a:9092/api/mirror/browser/same-user"
    assert headers == {"Authorization": "Bearer token-a"}
    assert calls == ["same-user"]


def test_expired_route_refreshes_node_generation_and_credential_together(monkeypatch):
    clock = [100.0]
    replies = []

    def handler(request):
        node = "a" if not replies else "b"
        replies.append(node)
        return httpx.Response(200, json={
            "nodeId": node, "generation": len(replies),
            "grpcEndpoint": f"{node}:9090", "panelEndpoint": f"http://{node}:9092",
            "publishHost": node, "serviceToken": f"token-{node}",
        })

    monkeypatch.setenv("BLADE_SANDBOX_CLUSTER_URL", "http://os-internal")
    monkeypatch.setenv("BLADE_OS_SERVICE_TOKEN", "test-service")
    monkeypatch.setattr(cluster_route, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    monkeypatch.setattr(cluster_route, "_client", httpx.Client(transport=httpx.MockTransport(handler)))
    cluster_route._cache.clear()
    first = cluster_route.resolve_sandbox_route("same-user")
    clock[0] += 1
    assert cluster_route.resolve_sandbox_route("same-user") == first
    clock[0] += 2
    second = cluster_route.resolve_sandbox_route("same-user")
    assert second.node_id == "b" and second.generation == 2
    assert second.grpc_endpoint == "b:9090" and second.service_token == "token-b"
    assert replies == ["a", "b"]


@pytest.mark.parametrize("failure", ["http503", "timeout"])
def test_expired_route_retains_binding_when_authority_fails(monkeypatch, failure):
    clock = [100.0]
    available = [True]

    def handler(request):
        if not available[0]:
            if failure == "timeout":
                raise httpx.ReadTimeout("authority timed out", request=request)
            return httpx.Response(503)
        return httpx.Response(200, json={
            "nodeId": "a", "generation": 1, "grpcEndpoint": "a:9090",
            "panelEndpoint": "http://a:9092", "publishHost": "a", "serviceToken": "token-a",
        })

    monkeypatch.setenv("BLADE_SANDBOX_CLUSTER_URL", "http://os-internal")
    monkeypatch.setenv("BLADE_OS_SERVICE_TOKEN", "test-service")
    monkeypatch.setattr(cluster_route, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    monkeypatch.setattr(cluster_route, "_client", httpx.Client(transport=httpx.MockTransport(handler)))
    cluster_route._cache.clear()
    assert cluster_route.resolve_sandbox_route("same-user").node_id == "a"
    clock[0] += 3
    available[0] = False
    before = cluster_route._cache["same-user"][0]
    assert cluster_route.resolve_sandbox_route("same-user").node_id == "a"
    assert cluster_route._cache["same-user"][0] == before
    with pytest.raises((httpx.HTTPStatusError, httpx.ReadTimeout)):
        cluster_route.resolve_sandbox_route("unknown-user")


@pytest.mark.parametrize("status", [400, 401, 403, 404, 409, 429])
def test_retained_route_does_not_hide_authoritative_rejection(monkeypatch, status):
    clock = [100.0]
    response_status = [200]

    def handler(request):
        if response_status[0] != 200:
            return httpx.Response(response_status[0])
        return httpx.Response(200, json={
            "nodeId": "a", "generation": 1, "grpcEndpoint": "a:19090",
            "panelEndpoint": "http://a:9092", "publishHost": "a", "serviceToken": "token-a",
        })

    monkeypatch.setenv("BLADE_SANDBOX_CLUSTER_URL", "http://os.internal")
    monkeypatch.setenv("BLADE_OS_SERVICE_TOKEN", "service")
    monkeypatch.setattr(cluster_route, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    monkeypatch.setattr(cluster_route, "_client", httpx.Client(transport=httpx.MockTransport(handler)))
    cluster_route._cache.clear()
    route = cluster_route.resolve_sandbox_route("owner")
    clock[0] += 3
    response_status[0] = status
    with pytest.raises(httpx.HTTPStatusError):
        cluster_route.resolve_sandbox_route("owner")
    assert cluster_route._cache["owner"][1] == route


def test_expired_retained_generation_rejects_late_older_reply(monkeypatch):
    clock = [100.0]
    generation = [8]

    def handler(request):
        return httpx.Response(200, json={
            "nodeId": str(generation[0]), "generation": generation[0],
            "grpcEndpoint": "a:19090", "panelEndpoint": "http://a:9092",
            "publishHost": "a", "serviceToken": "token-a",
        })

    monkeypatch.setenv("BLADE_SANDBOX_CLUSTER_URL", "http://os.internal")
    monkeypatch.setenv("BLADE_OS_SERVICE_TOKEN", "service")
    monkeypatch.setattr(cluster_route, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    monkeypatch.setattr(cluster_route, "_client", httpx.Client(transport=httpx.MockTransport(handler)))
    cluster_route._cache.clear()
    route = cluster_route.resolve_sandbox_route("owner")
    clock[0] += 3600
    generation[0] = 7
    assert cluster_route.resolve_sandbox_route("owner") == route


def test_prepared_provider_handoff_keeps_actual_transport(monkeypatch):
    from blade_agent.host.sandbox._blade_sandbox_client import BladeSandboxGrpcClient
    from blade_agent.host.sandbox.sandbox_service_provider import SandboxServiceProvider

    route = cluster_route.SandboxRoute(
        node_id="a", generation=3, grpc_endpoint="node-a:19090",
        panel_endpoint="http://node-a:9092", publish_host="node-a",
        service_token="token-a",
    )
    provider = SandboxServiceProvider(
        BladeSandboxGrpcClient(route.grpc_endpoint, route.service_token),
        user_id="local-user", sandbox_user_id="oauth-user", route=route,
    )

    def unexpected_lookup(*args):
        raise AssertionError("prepared handoff must not resolve placement again")

    monkeypatch.setattr(cluster_route, "resolve_sandbox_route", unexpected_lookup)
    assert provider.runner_route == {
        "nodeId": "a", "generation": 3, "grpcEndpoint": "node-a:19090",
        "panelEndpoint": "http://node-a:9092", "publishHost": "node-a",
        "serviceToken": "token-a",
    }


def test_cached_provider_detects_changed_placement(monkeypatch):
    from dataclasses import replace
    from blade_agent.host.sandbox._blade_sandbox_client import BladeSandboxGrpcClient
    from blade_agent.host.sandbox.sandbox_service_provider import SandboxServiceProvider

    original = cluster_route.SandboxRoute(
        node_id="a", generation=1, grpc_endpoint="a:19090",
        panel_endpoint="http://a:9092", publish_host="a", service_token="token-a",
    )
    provider = SandboxServiceProvider(
        BladeSandboxGrpcClient(original.grpc_endpoint, original.service_token),
        user_id="local-user", sandbox_user_id="oauth-user", route=original,
    )
    cluster_route._cache.clear()
    cluster_route._cache["oauth-user"] = (0, original)

    def unexpected_lookup(*args):
        raise AssertionError("prepared binding check contacted control")

    monkeypatch.setattr(cluster_route, "resolve_sandbox_route", unexpected_lookup)
    assert provider.binding_is_current()
    cluster_route._cache["oauth-user"] = (0, replace(original, generation=2))
    assert not provider.binding_is_current()
    cluster_route._cache.clear()
    assert provider.binding_is_current(), "eviction is not a placement revocation"
    cluster_route._cache["oauth-user"] = (0, replace(original, generation=0))
    assert provider.binding_is_current(), "older retained data cannot revoke a newer instance"
    # An already prepared operation still hands off its actual original transport.
    assert provider.runner_route["generation"] == 1


@pytest.mark.asyncio
async def test_grpc_cleanup_from_placement_thread_uses_channel_owner_loop():
    import asyncio
    from blade_agent.host.sandbox._blade_sandbox_client import BladeSandboxGrpcClient

    owner = asyncio.get_running_loop()
    client = BladeSandboxGrpcClient("127.0.0.1:1", "test-token")
    channel = client._get_channel()
    visits = []

    async def close():
        visits.append(asyncio.get_running_loop())
        await channel.close()

    client._channel = SimpleNamespace(close=close)
    await asyncio.wait_for(asyncio.to_thread(lambda: asyncio.run(client.close())), 2)
    assert visits == [owner]
    assert client._channel is None


def test_route_cache_bounds_retained_bindings_independently_of_freshness(monkeypatch):
    clock = [100.0]
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(200, json={"nodeId": "a", "generation": 1,
            "grpcEndpoint": "a:19090", "panelEndpoint": "http://a:9092",
            "publishHost": "a", "serviceToken": "node-credential"})

    monkeypatch.setenv("BLADE_SANDBOX_CLUSTER_URL", "http://os.internal")
    monkeypatch.setenv("BLADE_OS_SERVICE_TOKEN", "os-token")
    monkeypatch.setattr(cluster_route, "_client", httpx.Client(transport=httpx.MockTransport(handler)))
    monkeypatch.setattr(cluster_route, "_CACHE_MAX_ENTRIES", 2)
    monkeypatch.setattr(cluster_route, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    cluster_route._cache.clear()
    for user in ("a", "b", "c"):
        cluster_route.resolve_sandbox_route(user)
    assert list(cluster_route._cache) == ["b", "c"]
    assert cluster_route.resolve_sandbox_route("a").node_id == "a"
    assert len(calls) == 4
    clock[0] += 3
    cluster_route.resolve_sandbox_route("fresh")
    assert list(cluster_route._cache) == ["a", "fresh"]


def test_late_route_reply_does_not_replace_newer_cached_generation(monkeypatch):
    latest = cluster_route.SandboxRoute("b", 2, "b:19090", "http://b:9092", "b", "new-token")

    def handler(request):
        # Another concurrent lookup has received the newer placement while this reply was delayed.
        cluster_route._cache["owner"] = (cluster_route.time.monotonic() + 2, latest)
        return httpx.Response(200, json={"nodeId": "a", "generation": 1,
            "grpcEndpoint": "a:19090", "panelEndpoint": "http://a:9092",
            "publishHost": "a", "serviceToken": "old-token"})

    monkeypatch.setenv("BLADE_SANDBOX_CLUSTER_URL", "http://os.internal")
    monkeypatch.setenv("BLADE_OS_SERVICE_TOKEN", "os-token")
    monkeypatch.setattr(cluster_route, "_client", httpx.Client(transport=httpx.MockTransport(handler)))
    cluster_route._cache.clear()
    assert cluster_route.resolve_sandbox_route("owner") == latest
    assert cluster_route._cache["owner"][1] == latest


def test_overlapping_lookup_is_shared_across_ttl_and_eviction(monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    import threading
    import json

    clock = [100.0]
    started, release, joined = threading.Event(), threading.Event(), threading.Event()

    class ObservedFuture(cluster_route.Future):
        def result(self, *args, **kwargs):
            joined.set()
            return super().result(*args, **kwargs)

    monkeypatch.setattr(cluster_route, "Future", ObservedFuture)
    owner_calls = []
    changed = [False]

    def handler(request):
        user = json.loads(request.content)["user_id"]
        node = "b" if changed[0] else "a"
        generation = 2 if node == "b" else 1
        if user == "owner":
            owner_calls.append(node)
            if len(owner_calls) == 1:
                started.set()
                assert release.wait(2)
        return httpx.Response(200, json={"nodeId": node, "generation": generation,
            "grpcEndpoint": f"{node}:19090", "panelEndpoint": f"http://{node}:9092",
            "publishHost": node, "serviceToken": f"token-{node}"})

    monkeypatch.setenv("BLADE_SANDBOX_CLUSTER_URL", "http://os.internal")
    monkeypatch.setenv("BLADE_OS_SERVICE_TOKEN", "os-token")
    monkeypatch.setattr(cluster_route, "_client", httpx.Client(transport=httpx.MockTransport(handler)))
    monkeypatch.setattr(cluster_route, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    monkeypatch.setattr(cluster_route, "_CACHE_MAX_ENTRIES", 2)
    cluster_route._cache.clear()
    with ThreadPoolExecutor(max_workers=2) as workers:
        first = workers.submit(cluster_route.resolve_sandbox_route, "owner")
        try:
            assert started.wait(1)
            changed[0] = True
            clock[0] += 3
            cluster_route.resolve_sandbox_route("other-1")
            cluster_route.resolve_sandbox_route("other-2")
            second = workers.submit(cluster_route.resolve_sandbox_route, "owner")
            assert joined.wait(1), "overlapping caller did not join the same lookup"
            release.set()
            assert first.result(timeout=2) == second.result(timeout=2)
            assert owner_calls == ["a"]
        finally:
            release.set()
    clock[0] += 3
    assert cluster_route.resolve_sandbox_route("owner").node_id == "b"
    assert owner_calls == ["a", "b"]
    assert cluster_route._inflight == {}


@pytest.mark.parametrize("producer_timeout", [False, True], ids=["success", "read-timeout"])
def test_shared_lookup_waiters_receive_producer_network_outcome(monkeypatch, producer_timeout):
    """A producer may span multiple read budgets; followers share its outcome."""
    from concurrent.futures import ThreadPoolExecutor
    import threading

    clock = [0.0]
    started, joined, finish = threading.Event(), threading.Event(), threading.Event()
    calls = []

    class ClockedFuture(cluster_route.Future):
        # Model Future's total wait deadline with virtual time. The inner Future
        # still synchronizes the real threads; its bound only detects deadlocks.
        def result(self, timeout=None):
            deadline = None if timeout is None else clock[0] + timeout
            joined.set()
            assert finish.wait(2), "producer was never released"
            if deadline is not None and clock[0] >= deadline:
                raise TimeoutError("follower exhausted its separate total budget")
            return super().result(timeout=2)

    def handler(request):
        calls.append(request.url.path)
        started.set()
        assert finish.wait(2), "producer was never released"
        if producer_timeout:
            raise httpx.ReadTimeout("producer read timed out", request=request)
        return httpx.Response(200, json={"nodeId": "a", "generation": 1,
            "grpcEndpoint": "a:19090", "panelEndpoint": "http://a:9092",
            "publishHost": "a", "serviceToken": "node-token"})

    monkeypatch.setenv("BLADE_SANDBOX_CLUSTER_URL", "http://os.internal")
    monkeypatch.setenv("BLADE_OS_SERVICE_TOKEN", "os-token")
    monkeypatch.setattr(cluster_route, "Future", ClockedFuture)
    monkeypatch.setattr(cluster_route, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    cluster_route._cache.clear()
    with httpx.Client(transport=httpx.MockTransport(handler)) as client, ThreadPoolExecutor(max_workers=2) as workers:
        monkeypatch.setattr(cluster_route, "_client", client)
        first = workers.submit(cluster_route.resolve_sandbox_route, "phase-budget-owner")
        try:
            assert started.wait(2), "producer never reached control plane"
            second = workers.submit(cluster_route.resolve_sandbox_route, "phase-budget-owner")
            assert joined.wait(2), "follower did not join producer"
            clock[0] += cluster_route._LOOKUP_TIMEOUT_SECONDS + 1
            finish.set()
            if producer_timeout:
                errors = []
                for result in (first, second):
                    with pytest.raises(httpx.ReadTimeout) as caught:
                        result.result(timeout=2)
                    errors.append(caught.value)
                assert errors[0] is errors[1]
            else:
                assert first.result(timeout=2) is second.result(timeout=2)
            assert calls == ["/api/v1/sandbox-cluster/resolve"]
            assert cluster_route._inflight == {}
        finally:
            finish.set()


@pytest.mark.e2e
@pytest.mark.parametrize("producer_timeout", [False, True], ids=["success", "read-timeout"])
def test_shared_lookup_real_http_outcome(monkeypatch, producer_timeout):
    """Keep real HTTPX read-timeout coverage short and explicitly opted in."""
    from concurrent.futures import ThreadPoolExecutor
    from contextlib import suppress
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import json
    import threading

    started, joined = threading.Event(), threading.Event()
    headers_sent, release_body = threading.Event(), threading.Event()
    calls = []

    class ObservedFuture(cluster_route.Future):
        def result(self, *args, **kwargs):
            joined.set()
            return super().result(*args, **kwargs)

    class CoordinatedTransport(httpx.HTTPTransport):
        def handle_request(self, request):
            # Register both callers before starting the network timeout budget.
            started.set()
            assert joined.wait(2), "follower did not join producer"
            return super().handle_request(request)

    class ControlPlane(BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers["Content-Length"]))
            calls.append(self.path)
            body = json.dumps({"nodeId": "a", "generation": 1,
                "grpcEndpoint": "a:19090", "panelEndpoint": "http://a:9092",
                "publishHost": "a", "serviceToken": "node-token"}).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.flush()
            headers_sent.set()
            assert release_body.wait(2), "body was never released"
            with suppress(BrokenPipeError, ConnectionResetError):
                self.wfile.write(body)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), ControlPlane)
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    thread.start()
    monkeypatch.setenv("BLADE_SANDBOX_CLUSTER_URL", f"http://127.0.0.1:{server.server_port}")
    monkeypatch.setenv("BLADE_OS_SERVICE_TOKEN", "os-token")
    monkeypatch.setattr(cluster_route, "Future", ObservedFuture)
    cluster_route._cache.clear()
    timeout = httpx.Timeout(2, read=0.05 if producer_timeout else 2)
    try:
        with httpx.Client(transport=CoordinatedTransport(trust_env=False), timeout=timeout) as client, ThreadPoolExecutor(max_workers=2) as workers:
            monkeypatch.setattr(cluster_route, "_client", client)
            first = workers.submit(cluster_route.resolve_sandbox_route, "network-outcome-owner")
            try:
                assert started.wait(2), "producer never reached transport"
                second = workers.submit(cluster_route.resolve_sandbox_route, "network-outcome-owner")
                assert headers_sent.wait(2), "producer never received headers"
                if producer_timeout:
                    errors = []
                    for result in (first, second):
                        with pytest.raises(httpx.ReadTimeout) as caught:
                            result.result(timeout=2)
                        errors.append(caught.value)
                    assert errors[0] is errors[1]
                else:
                    release_body.set()
                    assert first.result(timeout=2) is second.result(timeout=2)
                assert calls == ["/api/v1/sandbox-cluster/resolve"]
                assert cluster_route._inflight == {}
            finally:
                release_body.set()
    finally:
        release_body.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)

@pytest.mark.process
def test_restarted_ba_without_retained_route_fails_closed(monkeypatch):
    """A fresh process cannot turn another worker's old cache into authority."""
    import os
    import subprocess
    import sys
    import threading
    import time
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    calls = []

    class UnavailableControl(BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers.get("Content-Length", "0")))
            calls.append(self.path)
            self.send_response(503)
            self.end_headers()

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), UnavailableControl)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    user = "restart-known-user"
    route = cluster_route.SandboxRoute("old-node", 1, "old-node:19090", "http://old-node:9092", "old-node", "qa-node-token")
    monkeypatch.setenv("BLADE_SANDBOX_CLUSTER_URL", f"http://127.0.0.1:{server.server_port}")
    monkeypatch.setenv("BLADE_OS_SERVICE_TOKEN", "qa-routing-token")
    monkeypatch.setenv("BLADE_SERVICE_SANDBOX_URL", "127.0.0.1:1")
    with cluster_route._lock:
        cluster_route._cache[user] = (time.monotonic() + 60, route)
    try:
        assert cluster_route.resolve_sandbox_route(user) == route
        env = {**os.environ, "PYTHONPATH": os.pathsep.join(sys.path)}
        result = subprocess.run([sys.executable, "-c", """
import httpx
from blade_agent.host.sandbox.cluster_route import resolve_sandbox_route
try:
    resolve_sandbox_route('restart-known-user')
except httpx.HTTPStatusError as error:
    assert error.response.status_code == 503
else:
    raise AssertionError('fresh process followed an unverified fallback')
"""], env=env, capture_output=True, text=True, timeout=15)
        assert result.returncode == 0, result.stderr
        assert len(calls) == 1
    finally:
        with cluster_route._lock:
            cluster_route._cache.pop(user, None)
        server.shutdown()
        server.server_close()
        thread.join(2)


@pytest.mark.parametrize("status,detail,typed", [
    (503, "no_ready_node_capacity", True),
    (500, "no_ready_node_capacity", False),
    (503, "control_operation_failed", False),
])
def test_capacity_error_requires_explicit_control_code(monkeypatch, status, detail, typed):
    monkeypatch.setenv("BLADE_SANDBOX_CLUSTER_URL", "http://os-internal")
    monkeypatch.setenv("BLADE_OS_SERVICE_TOKEN", "test-service")
    monkeypatch.setattr(cluster_route, "_client", httpx.Client(transport=httpx.MockTransport(
        lambda _: httpx.Response(status, json={"detail": detail})
    )))
    cluster_route._cache.clear()
    with pytest.raises(httpx.HTTPStatusError) as caught:
        cluster_route.resolve_sandbox_route("new-user")
    assert isinstance(caught.value, cluster_route.SandboxCapacityUnavailable) is typed

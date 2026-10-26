"""Private BSS/control-plane transports must not use outbound environment proxies."""
from __future__ import annotations

import asyncio
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import grpc
import httpx
import pytest

from blade_agent.host.sandbox import cluster_route
from blade_agent.host.sandbox._blade_sandbox_client import BladeSandboxGrpcClient, skill_pb2, skill_pb2_grpc


@pytest.mark.parametrize("client_kind", ["placement", "user-home", "os-service"])
def test_control_plane_ignores_environment_proxy(monkeypatch, client_kind):
    reached = []
    proxied = []

    class Origin(BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers.get("Content-Length", "0")))
            reached.append(self.path)
            data = json.dumps({"nodeId": "a", "generation": 1, "grpcEndpoint": "a:19090",
                "panelEndpoint": "https://a:9092", "publishHost": "a", "serviceToken": "node-token"}).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        do_GET = do_POST

        def log_message(self, *args):
            pass

    class Proxy(Origin):
        def do_POST(self):
            proxied.append(self.path)
            self.send_error(502)

        do_GET = do_POST

    origin = ThreadingHTTPServer(("127.0.0.1", 0), Origin)
    proxy = ThreadingHTTPServer(("127.0.0.1", 0), Proxy)
    threads = [threading.Thread(target=server.serve_forever, daemon=True) for server in (origin, proxy)]
    for thread in threads:
        thread.start()
    try:
        address = f"http://127.0.0.1:{proxy.server_port}"
        for name in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
            monkeypatch.setenv(name, address)
        for name in ("NO_PROXY", "no_proxy"):
            monkeypatch.setenv(name, "")
        monkeypatch.setenv("BLADE_SANDBOX_CLUSTER_URL", f"http://127.0.0.1:{origin.server_port}")
        monkeypatch.setenv("BLADE_OS_SERVICE_TOKEN", "os-token")
        cluster_route._cache.clear()
        # Negative control: ordinary environment-aware HTTP is intercepted by the trap.
        with httpx.Client(timeout=2) as raw:
            assert raw.post(f"http://127.0.0.1:{origin.server_port}/api/v1/sandbox-cluster/resolve").status_code == 502
        assert proxied
        proxied.clear()
        base = f"http://127.0.0.1:{origin.server_port}"
        if client_kind == "placement":
            with cluster_route._new_control_client() as client:
                monkeypatch.setattr(cluster_route, "_client", client)
                assert cluster_route.resolve_sandbox_route("owner").node_id == "a"
            assert reached == ["/api/v1/sandbox-cluster/resolve"]
        elif client_kind == "user-home":
            from blade_agent.host import _engine_runtime

            monkeypatch.setattr(_engine_runtime, "_blade_os_client", None)
            with _engine_runtime._blade_os_http_client(base, "os-token") as client:
                assert client.get("/probe").status_code == 200
            assert reached == ["/probe"]
        else:
            from blade_agent.services.blade_os_client import BladeOsClient

            result = asyncio.run(BladeOsClient(base, "os-token")._request("GET", "/probe"))
            assert result.ok
            assert reached == ["/probe"]
        assert proxied == []
    finally:
        for server in (origin, proxy):
            server.shutdown()
            server.server_close()
        for thread in threads:
            thread.join(timeout=2)


@pytest.mark.asyncio
async def test_grpc_client_ignores_environment_proxy(monkeypatch):
    proxied = []

    async def reject(reader, writer):
        proxied.append(True)
        writer.write(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n")
        await writer.drain()
        writer.close()
        await writer.wait_closed()

    proxy = await asyncio.start_server(reject, "127.0.0.1", 0)
    address = f"http://127.0.0.1:{proxy.sockets[0].getsockname()[1]}"
    for name in ("grpc_proxy", "https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"):
        monkeypatch.setenv(name, address)
    for name in ("no_grpc_proxy", "no_proxy", "NO_PROXY"):
        monkeypatch.setenv(name, "")

    class Skills(skill_pb2_grpc.SkillServiceServicer):
        async def ReconcileBladeCLI(self, request, context):
            return skill_pb2.ReconcileBladeCLIResponse(runtime_architecture="amd64", needs_push=False)

    server = grpc.aio.server()
    skill_pb2_grpc.add_SkillServiceServicer_to_server(Skills(), server)
    port = server.add_insecure_port("127.0.0.1:0")
    await server.start()
    client = BladeSandboxGrpcClient(f"127.0.0.1:{port}", "node-token")
    try:
        # Negative control: demonstrate that these environment settings actually intercept gRPC.
        raw = grpc.aio.insecure_channel(f"127.0.0.1:{port}")
        try:
            with pytest.raises(grpc.aio.AioRpcError):
                await skill_pb2_grpc.SkillServiceStub(raw).ReconcileBladeCLI(
                    skill_pb2.ReconcileBladeCLIRequest(fingerprint="test"), timeout=1,
                )
        finally:
            await raw.close()
        assert proxied
        proxied.clear()
        result = await asyncio.wait_for(client.reconcile_blade_cli("test"), 3)
        assert result.runtime_architecture == "amd64"
        assert proxied == []
    finally:
        await client.close()
        await server.stop(0)
        proxy.close()
        await proxy.wait_closed()

"""Best-effort request attribution without credential/body logging or request IO."""

from __future__ import annotations

import json
import os
import queue
import re
import sys
import threading
import time
import uuid
from typing import Any
from urllib.parse import urlsplit

from .backend_marker import worker_id

_PRIVATE_PATH = re.compile(r"(/share/|/projects/export/download/).*")


def safe_path(path: str) -> str:
    return _PRIVATE_PATH.sub(r"\1[redacted]", path.split("?", 1)[0])[:1024]


_ID = re.compile(r"^[0-9a-f]{32}$")


def origin(value: str) -> str:
    try:
        url = urlsplit(value[:2048])
        if url.scheme not in {"http", "https"} or not url.hostname or url.username:
            return ""
        host = url.hostname
        if ":" in host:
            host = f"[{host}]"
        return f"{url.scheme}://{host}" + (f":{url.port}" if url.port else "")
    except ValueError:
        return ""


class AccessWriter:
    """One bounded queue per process; encoding and stdout IO happen off-loop."""

    def __init__(self) -> None:
        self.records: queue.Queue[dict[str, Any]] = queue.Queue(4096)
        self.dropped = 0
        threading.Thread(target=self._write, daemon=True, name="http-access").start()

    def emit(self, record: dict[str, Any]) -> None:
        try:
            self.records.put_nowait(record)
        except queue.Full:
            self.dropped += 1

    def _write(self) -> None:
        while True:
            record = self.records.get()
            try:
                # Only the event-loop producer updates this counter; report the
                # cumulative value so races cannot lose increments.
                record["dropped_total"] = self.dropped
                sys.stdout.write(json.dumps(record, ensure_ascii=True) + "\n")
                sys.stdout.flush()
            except Exception:
                # Observability must never take down serving.
                pass


_writer: AccessWriter | None = None


class HTTPAccessLog:
    def __init__(self, app: Any, emit: Any = None) -> None:
        global _writer
        self.app = app
        if emit is None:
            if _writer is None:
                _writer = AccessWriter()
            emit = _writer.emit
        self.emit = emit
        self.worker = worker_id()

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        headers = dict(scope.get("headers", []))
        request_id = headers.get(b"x-request-id", b"").decode("latin1")
        if not _ID.fullmatch(request_id):
            request_id = uuid.uuid4().hex
        # Share state with FastAPI and preserve correlation for internal calls.
        state = scope.setdefault("state", {})
        scope["headers"] = [
            (k, v) for k, v in scope.get("headers", []) if k.lower() != b"x-request-id"
        ] + [(b"x-request-id", request_id.encode())]
        started = time.monotonic()
        status = 500
        transport = scope.get("path", "").startswith("/socket.io")

        async def observed(message: Any) -> None:
            nonlocal status, transport
            if message["type"] == "http.response.start":
                status = message["status"]
                response_headers = [
                    (k, v)
                    for k, v in message.get("headers", [])
                    if k.lower() != b"x-request-id"
                ]
                transport |= any(
                    k.lower() == b"content-type" and b"text/event-stream" in v
                    for k, v in response_headers
                )
                response_headers.append((b"x-request-id", request_id.encode()))
                message = {**message, "headers": response_headers}
            await send(message)

        completed = False
        try:
            await self.app(scope, receive, observed)
            completed = True
        finally:
            user = state.get("blade_auth_user") or state.get("api_key_user")
            route = getattr(scope.get("route"), "path", "unrouted")
            path = safe_path(scope.get("path", ""))
            parts = path.split("/")
            forwarded = headers.get(b"x-forwarded-for", b"")[:256].decode("latin1")
            if not re.fullmatch(r"[0-9a-fA-F:., ]*", forwarded):
                forwarded = ""
            self.emit(
                {
                    "event": "http_access",
                    "component": "python",
                    "timestamp": time.time(),
                    "request_id": request_id,
                    "worker": self.worker,
                    "pid": os.getpid(),
                    "method": scope.get("method", "")[:16],
                    "path": path,
                    "route": route,
                    "session_id": parts[3]
                    if len(parts) > 3 and parts[1:3] == ["api", "sessions"]
                    else "",
                    "user_id": str(getattr(user, "id", "")),
                    "key_id": str(getattr(state.get("api_key_record"), "id", "")),
                    "user_agent_claim": headers.get(b"user-agent", b"")[:256].decode(
                        "latin1"
                    ),
                    "auth_source": state.get(
                        "blade_auth_source",
                        "api_key" if state.get("api_key_user") else "",
                    ),
                    "peer_ip": (scope.get("client") or ("",))[0],
                    "forwarded_for_claim": forwarded,
                    "origin_claim": origin(
                        headers.get(b"origin", b"").decode("latin1")
                    ),
                    "referer_origin_claim": origin(
                        headers.get(b"referer", b"").decode("latin1")
                    ),
                    "client_claim": headers.get(b"x-blade-client", b"")[:128].decode(
                        "latin1"
                    ),
                    "status": status,
                    "completed": completed,
                    "duration_ms": round((time.monotonic() - started) * 1000, 3),
                    "transport": transport,
                }
            )

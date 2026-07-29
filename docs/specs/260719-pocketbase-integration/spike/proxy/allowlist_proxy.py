#!/usr/bin/env python3
"""Minimal default-deny allowlist reverse proxy (spike for P0-2).

Fronts a PocketBase instance on loopback and only forwards requests that match an
explicit (method, path-regex) allowlist derived from the app's declared collections.
Everything else -> 403 (default deny). Demonstrates management-API isolation.

Usage: allowlist_proxy.py <listen_port> <upstream_port> <business_col> <auth_col>
"""
import re
import sys
import http.server
import urllib.request
import urllib.error

LISTEN = int(sys.argv[1])
UPSTREAM = f"http://127.0.0.1:{int(sys.argv[2])}"
BIZ = sys.argv[3]      # e.g. notes
AUTH = sys.argv[4]     # e.g. appusers

# Default-deny allowlist. Order: (method_set, compiled_regex).
# Only declared business/auth/realtime/static + minimal auth endpoints are allowed.
ALLOW = [
    ({"GET"}, re.compile(r"^/$")),
    ({"GET"}, re.compile(r"^/api/health$")),
    # realtime (SSE)
    ({"GET", "POST"}, re.compile(r"^/api/realtime$")),
    # business records CRUD (only the declared collection)
    ({"GET", "POST", "PATCH", "DELETE"}, re.compile(rf"^/api/collections/{re.escape(BIZ)}/records(/[^/]+)?$")),
    # auth collection: login + refresh ONLY (not management)
    ({"POST"}, re.compile(rf"^/api/collections/{re.escape(AUTH)}/auth-with-password$")),
    ({"POST"}, re.compile(rf"^/api/collections/{re.escape(AUTH)}/auth-refresh$")),
    # auth records: allow self CRUD path (rules still enforce ownership on backend)
    ({"GET", "POST", "PATCH"}, re.compile(rf"^/api/collections/{re.escape(AUTH)}/records(/[^/]+)?$")),
    # file download for the business collection
    ({"GET"}, re.compile(rf"^/api/files/{re.escape(BIZ)}/[^/]+/[^/]+$")),
]


def allowed(method, path):
    p = path.split("?", 1)[0]
    for methods, rx in ALLOW:
        if method in methods and rx.match(p):
            return True
    return False


class H(http.server.BaseHTTPRequestHandler):
    def _handle(self):
        if not allowed(self.command, self.path):
            body = b'{"proxy":"default-deny","blocked":true}'
            self.send_response(403)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        length = int(self.headers.get("Content-Length", 0) or 0)
        data = self.rfile.read(length) if length else None
        req = urllib.request.Request(UPSTREAM + self.path, data=data, method=self.command)
        for k, v in self.headers.items():
            if k.lower() not in ("host", "content-length"):
                req.add_header(k, v)
        is_realtime = self.command == "GET" and self.path.split("?", 1)[0] == "/api/realtime"
        try:
            with urllib.request.urlopen(req, timeout=None if is_realtime else 10) as r:
                if is_realtime:
                    self.send_response(r.status)
                    self.send_header("Content-Type", r.headers.get("Content-Type", "text/event-stream"))
                    self.send_header("Cache-Control", r.headers.get("Cache-Control", "no-cache"))
                    self.end_headers()
                    while chunk := r.read1(64 * 1024):
                        self.wfile.write(chunk)
                        self.wfile.flush()
                    return
                payload = r.read()
                self.send_response(r.status)
                self.send_header("Content-Type", r.headers.get("Content-Type", "application/json"))
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
        except urllib.error.HTTPError as e:
            payload = e.read()
            self.send_response(e.code)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        self._handle()

    def do_POST(self):
        self._handle()

    def do_PATCH(self):
        self._handle()

    def do_DELETE(self):
        self._handle()

    def log_message(self, *a):
        pass


http.server.ThreadingHTTPServer(("127.0.0.1", LISTEN), H).serve_forever()

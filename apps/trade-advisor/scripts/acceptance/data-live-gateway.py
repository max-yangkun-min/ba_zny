"""Opt-in isolated real-provider HTTP probe, with real isolated app authentication.

Only the auth origin is redirected. Providers, credentials, schemas and SDK are real.
No scheduler starts and the production auth service or database is never changed.
"""
import json
import importlib
import os
from http.server import ThreadingHTTPServer
from pathlib import Path
import sys
from urllib.request import Request

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import user_security

origin = os.environ["TRADE_AUDIT_AUTH_ORIGIN"]
if not origin.startswith("http://127.0.0.1:") or origin.endswith(":21031"):
    raise RuntimeError("Requires an isolated loopback application")
original_urlopen = user_security.urlopen


def isolated_auth(request, *args, **kwargs):
    if isinstance(request, Request) and request.full_url == "http://127.0.0.1:21031/api/auth/me":
        request = Request(origin + "/api/auth/me", headers=dict(request.header_items()), method="GET")
    return original_urlopen(request, *args, **kwargs)


user_security.urlopen = isolated_auth
gap_up_server = importlib.import_module("gap_up_server")
TDX = importlib.import_module("tdx_provider").TDX
# Provider evidence defaults to the source tree's data directory, which may be a
# production symlink. Acceptance always writes to its own ready-file directory.
historical_data = importlib.import_module("historical_data")
historical_data.ROOT = (
    Path(os.environ["TRADE_AUDIT_READY_FILE"]).resolve().parent / "provider-state"
)


class AuditHandler(gap_up_server.Handler):
    def do_GET(self):
        if self.path == "/audit/metrics":
            try:
                user_security.authenticate(self.headers)
            except user_security.SecurityError as error:
                return self._json({"error": str(error)}, error.status)
            return self._json({"sdkInvocationsAcknowledged": TDX.sdk_invocations})
        return super().do_GET()


server = ThreadingHTTPServer(("127.0.0.1", 0), AuditHandler)
Path(os.environ["TRADE_AUDIT_READY_FILE"]).write_text(json.dumps({"port": server.server_address[1]}))
try:
    server.serve_forever()
finally:
    TDX.worker.shutdown()
    server.server_close()

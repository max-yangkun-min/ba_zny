"""ASGI signature guard for hosted MCP servers. Wrap the MCP app with PluginAuth.

Only an isolated readiness app may accept unsigned requests; ordinary MCP RPCs
always require gateway signatures. The Host probes through the local readiness
header, which cannot authorize tools/call.
"""
import base64
import hashlib
import json
import os
import time
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey


def decode(value):
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


class PluginAuth:
    def __init__(self, app):
        self.app = app
        self.key = Ed25519PublicKey.from_public_bytes(decode(os.environ["BLADE_PLUGIN_PUBLIC_KEY"]))
        self.target = {name: os.environ[env] for name, env in (
            ("plugin", "BLADE_PLUGIN_ID"), ("server", "BLADE_PLUGIN_SERVER"),
            ("generation", "BLADE_PLUGIN_GENERATION"))}
        self.nonces = {}

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        body = bytearray()
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            body.extend(message.get("body", b""))
            if len(body) > 4 * 1024 * 1024:
                return await self.reject(send)
            if not message.get("more_body"):
                break
        headers = {k.decode().lower(): v.decode() for k, v in scope["headers"]}
        # Probe identity is a per-generation capability and only admits protocol
        # setup/introspection. It cannot submit business calls or personal meta.
        probe = headers.get("x-blade-plugin-probe") == os.environ["BLADE_PLUGIN_PROBE"]
        if probe:
            try:
                rpc = json.loads(body) if body else {}
                if scope["method"] == "POST" and rpc.get("method") not in (
                    "initialize", "notifications/initialized", "tools/list"):
                    raise ValueError()
            except (ValueError, TypeError):
                return await self.reject(send)
        else:
            try:
                raw = decode(headers["x-blade-plugin-claims"])
                self.key.verify(decode(headers["x-blade-plugin-signature"]), raw)
                claims = json.loads(raw)
                now = int(time.time())
                if any(claims.get(k) != v for k, v in self.target.items()):
                    raise ValueError()
                if (claims["method"] != scope["method"] or
                    not now < claims["expires"] <= now + 30 or
                    not claims["user"] or not claims["session"] or
                    claims["body_sha256"] != hashlib.sha256(body).hexdigest()):
                    raise ValueError()
                self.nonces = {k: v for k, v in self.nonces.items() if v > now}
                nonce = claims["nonce"]
                if not nonce or nonce in self.nonces:
                    raise ValueError()
                self.nonces[nonce] = claims["expires"]
            except Exception:
                return await self.reject(send)
        delivered = False

        async def replay():
            nonlocal delivered
            if not delivered:
                delivered = True
                return {"type": "http.request", "body": bytes(body), "more_body": False}
            return await receive()

        await self.app(scope, replay, send)

    @staticmethod
    async def reject(send):
        await send({"type": "http.response.start", "status": 403, "headers": []})
        await send({"type": "http.response.body", "body": b"Plugin request unauthorized"})

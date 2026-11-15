"""Purpose-bound credentials; wire format shared with Go serviceauth/purpose.go."""
from __future__ import annotations

import base64
import json
import os
import time

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

PREFIX = "ba-purpose-v1."


def _cipher(key: bytes) -> AESGCM:
    if len(key) != 32:
        raise ValueError("invalid service key")
    return AESGCM(HKDF(algorithm=hashes.SHA256(), length=32, salt=None,
                      info=b"blade-agent/credential-purpose/v1").derive(key))


def seal(key: bytes, purpose: str, token: str, *, expires: int | None = None) -> str:
    if purpose not in ("runtime", "backend", "owner") or not token or token.startswith(PREFIX):
        raise ValueError("invalid credential purpose")
    prefix = PREFIX + purpose + "."
    raw = json.dumps({"purpose": purpose, "token": token,
                      "expires": expires if expires is not None else int(time.time()) + 86400 * 30},
                     separators=(",", ":")).encode()
    nonce = os.urandom(12)
    return prefix + base64.urlsafe_b64encode(nonce + _cipher(key).encrypt(nonce, raw, prefix.encode())).decode().rstrip("=")


def open_credential(key: bytes, token: str) -> tuple[str, str]:
    if not token.startswith(PREFIX):
        return "", token
    try:
        purpose, encoded = token[len(PREFIX):].split(".", 1)
        prefix = PREFIX + purpose + "."
        raw = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4))
        data = json.loads(_cipher(key).decrypt(raw[:12], raw[12:], prefix.encode()))
        if (purpose not in ("runtime", "backend", "owner") or data["purpose"] != purpose
                or data["expires"] <= time.time() or not data["token"]
                or data["token"].startswith(PREFIX)):
            raise ValueError("invalid purpose")
        return purpose, data["token"]
    except Exception as exc:
        raise ValueError("invalid or expired purpose credential") from exc


def runtime_path_allowed(path: str) -> bool:
    if path == "/api/auth/sdk/authorize":
        return True
    return not any(path == p or path.startswith(p + "/") for p in
                   ("/api/auth", "/api/user/api-keys", "/api/user/pat", "/api/admin", "/api/subaccounts"))


def runtime_request_allowed(method: str, path: str) -> bool:
    if not runtime_path_allowed(path):
        return False
    path = path.rstrip("/")
    return not (method not in ("GET", "HEAD") and path.startswith("/api/connectors/")
                and path.endswith(("/rules", "/push-settings")))

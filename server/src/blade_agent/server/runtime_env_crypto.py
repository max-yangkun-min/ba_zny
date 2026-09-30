"""Wire format shared with ba/internal/runner/serviceauth/runtime_env.go.

Standard base64(nonce || AES-GCM ciphertext || tag); credentials stay in memory.
"""

import base64
import json
import hashlib
import hmac
import os

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF


def _cipher(key: bytes) -> AESGCM:
    if len(key) != 32:
        raise ValueError("invalid runner service key length")
    derived = HKDF(
        algorithm=hashes.SHA256(), length=32, salt=None,
        info=b"blade-agent/runtime-env/v1",
    ).derive(key)
    return AESGCM(derived)


def _aad(session_id: str, run_id: str) -> bytes:
    if not session_id or not run_id:
        raise ValueError("runtime environment requires session and run IDs")
    # Match Go encoding/json (including its HTML escaping).
    value = json.dumps([session_id, run_id], ensure_ascii=False, separators=(",", ":"))
    for char, escaped in (("&", "\\u0026"), ("<", "\\u003c"), (">", "\\u003e"),
                          ("\u2028", "\\u2028"), ("\u2029", "\\u2029")):
        value = value.replace(char, escaped)
    return value.encode()


def derive_daemon_token(key: bytes, container_id: str) -> str:
    """Match serviceauth.DaemonToken without exposing the shared service key."""
    if len(key) != 32 or not container_id:
        raise ValueError("service key and container ID are required")
    return hmac.new(key, container_id.encode(), hashlib.sha256).hexdigest()


def encrypt_runtime_secrets(
    key: bytes, session_id: str, run_id: str, env: dict[str, str] | None,
    *, registry_token: str | None = None,
) -> str:
    env = {} if env is None else env
    if not isinstance(env, dict) or any(not isinstance(k, str) or not isinstance(v, str)
                                        for k, v in env.items()):
        raise ValueError("invalid runtime environment values")
    if registry_token is not None and not isinstance(registry_token, str):
        raise ValueError("invalid registry credential")
    # One envelope, two separate purposes: registry credentials are never env.
    payload = {"runtime_env": env, "registry_token": registry_token or ""}
    nonce = os.urandom(12)
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode()
    return base64.b64encode(nonce + _cipher(key).encrypt(nonce, raw, _aad(session_id, run_id))).decode()


def decrypt_runtime_secrets(
    key: bytes, session_id: str, run_id: str, encoded: str,
) -> tuple[dict[str, str], str | None]:
    raw = base64.b64decode(encoded, validate=True)
    if len(raw) < 28:
        raise ValueError("invalid encrypted runtime credentials")
    payload = json.loads(_cipher(key).decrypt(raw[:12], raw[12:], _aad(session_id, run_id)))
    if not isinstance(payload, dict) or set(payload) != {"runtime_env", "registry_token"}:
        raise ValueError("invalid runtime credentials")
    env, token = payload["runtime_env"], payload["registry_token"]
    if not isinstance(env, dict) or any(not isinstance(k, str) or not isinstance(v, str)
                                        for k, v in env.items()):
        raise ValueError("invalid runtime environment values")
    if not isinstance(token, str):
        raise ValueError("invalid registry credential")
    return env, token or None


def encrypt_runtime_env(key: bytes, session_id: str, run_id: str, env: dict[str, str]) -> str:
    return encrypt_runtime_secrets(key, session_id, run_id, env)


def decrypt_runtime_env(key: bytes, session_id: str, run_id: str, encoded: str) -> dict[str, str]:
    return decrypt_runtime_secrets(key, session_id, run_id, encoded)[0]

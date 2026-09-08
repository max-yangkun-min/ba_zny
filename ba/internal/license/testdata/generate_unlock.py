"""Regenerate fixtures with Python ecdsa (the existing bdlu2 implementation).

The fixed scalar below is PUBLIC TEST DATA, never the deployed signing key.
Run with the repository Python environment; no network or credentials needed.
"""
import base64
import json
from pathlib import Path

from ecdsa import SECP256k1, SigningKey

key = SigningKey.from_secret_exponent(1, curve=SECP256k1)

def b64(value):
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode()

cases = []
for name, payload, valid in [
    ("valid", {"exp": 4102444800}, True),
    ("unicode", {"说明": "开发 <>&\u2028\u2029😀\n", "exp": 4102444800}, True),
    ("numbers", {"exp": 4102444800.0, "values": [-0.0, 1e-7, 1e-4, 1e15, 1e16, 1.2345678901234567, 9007199254740993, 10**50]}, True),
    ("nested", {"exp": 4102444800, "data": {"z": True, "a": [None, False, "\\u2028"]}}, True),
    ("expired", {"exp": 1700000000}, False),
    ("boolean-exp", {"exp": True}, False),
    ("string-exp", {"exp": "4102444800"}, False),
]:
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    # Transport whitespace/escaped unicode are deliberately not canonical.
    transport = json.dumps(payload, indent=2, ensure_ascii=True)
    signature = key.sign_deterministic(canonical.encode())  # SHA1, raw r||s
    cases.append(dict(name=name, payload=transport, canonical=canonical,
                      token=f"bdlu2.{b64(transport.encode())}.{b64(signature)}", valid=valid))
Path(__file__).with_name("unlock.json").write_text(json.dumps(
    {"public_key": key.verifying_key.to_pem().decode(), "cases": cases},
    ensure_ascii=False, indent=2) + "\n")

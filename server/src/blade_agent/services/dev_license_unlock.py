"""开发构建专用的 license 门旁路（spec 260707-license-fail-close §5A + dev-unlock-passphrase-signer）。

本模块**不进任何镜像**：cicd/Dockerfile 与 Dockerfile.release 在 COPY 后立即删除
本文件，并在最终阶段断言 import 必须失败（剔除回归 = 构建失败）。交付盒子上不存在
这段代码，任何配置都无法激活；因此它不构成生产绕过面（§5A.3）。

激活条件（三道互锁，全部满足才旁路 license 门）：
1. 本模块存在（=源码开发环境，非镜像）；
2. BLADE_ENV != production；
3. 环境变量 BLADE_DEV_LICENSE_UNLOCK 是一个**未过期、且用 license_server 私钥签名**
   的密串（格式 bdlu2.<base64url payload>.<base64url ecdsa 签名>）。

密串由 license_server 的 superadmin 在「开发旁路」页签发（带任意到期时间）。本模块只
内置**公钥**验签——泄漏公钥/源码/镜像也伪造不了密串、也改不了到期时间（改任何字节验签
即失败）。密串过期后旁路自动失效（恒 fail-close），需重新签发。
"""

import base64
import json
import logging
import os
import time

from ecdsa import BadSignatureError, VerifyingKey

logger = logging.getLogger(__name__)

# license_server 的 secp256k1 公钥（与 license 证书同一把私钥的公钥；仅用于验签旁路密串）。
_PUBLIC_KEY_PEM = """-----BEGIN PUBLIC KEY-----
MFYwEAYHKoZIzj0CAQYFK4EEAAoDQgAE0pJ8MjBA/C/iVJQ+/2nhxQXObJSTUnm/e0GXJ8JdigAu
VHTVItpcsN+W8rRSK09SWvgSWBekf4Tuh3I005bS0Q==
-----END PUBLIC KEY-----"""

_PREFIX = "bdlu2"

_cached: bool | None = None


def _canonical_payload(payload) -> bytes:
    """与 license_server core/_license_sign.py::canonical_payload 字节级一致。"""
    return json.dumps(
        dict(payload), sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode("utf-8")


def _b64url_decode(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _verify_passphrase(raw: str) -> bool:
    """验签 + 查过期。任何格式/签名/过期问题都返回 False（fail-close）。"""
    try:
        prefix, payload_b64, sig_b64 = raw.split(".")
    except ValueError:
        logger.warning("BLADE_DEV_LICENSE_UNLOCK 格式非法（应为 bdlu2.<payload>.<sig>）")
        return False
    if prefix != _PREFIX:
        logger.warning("BLADE_DEV_LICENSE_UNLOCK 前缀非 %s，拒绝", _PREFIX)
        return False
    try:
        message = _b64url_decode(payload_b64)
        payload = json.loads(message)
        # 用 canonical 重算，防 payload 段被重排/加空格绕过（签名对 canonical 生效）
        VerifyingKey.from_pem(_PUBLIC_KEY_PEM).verify(
            _b64url_decode(sig_b64), _canonical_payload(payload)
        )
    except (BadSignatureError, ValueError, KeyError, json.JSONDecodeError) as exc:
        logger.warning("BLADE_DEV_LICENSE_UNLOCK 验签失败：%s", exc)
        return False
    exp = payload.get("exp")
    if not isinstance(exp, (int, float)) or exp <= time.time():
        logger.warning("BLADE_DEV_LICENSE_UNLOCK 已过期（exp=%s），license 门保持 fail-close", exp)
        return False
    return True


def is_dev_unlocked() -> bool:
    """license 门是否被开发旁路激活（结果进程内缓存，首次判定记 warning）。"""
    global _cached
    if _cached is not None:
        return _cached
    if os.environ.get("BLADE_ENV", "").strip().lower() == "production":
        _cached = False
        return False
    supplied = os.environ.get("BLADE_DEV_LICENSE_UNLOCK", "")
    if not supplied:
        _cached = False
        return False
    _cached = _verify_passphrase(supplied)
    if _cached:
        logger.warning(
            "dev license unlock 生效——license 门旁路（仅存在于源码开发环境，镜像中无此代码路径）"
        )
    return _cached

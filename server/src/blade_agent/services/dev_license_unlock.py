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

from ecdsa import VerifyingKey

logger = logging.getLogger(__name__)

# license_server 的 secp256k1 公钥（与 license 证书同一把私钥的公钥；仅用于验签旁路密串）。
_PUBLIC_KEY_PEM = """-----BEGIN PUBLIC KEY-----
MFYwEAYHKoZIzj0CAQYFK4EEAAoDQgAE0pJ8MjBA/C/iVJQ+/2nhxQXObJSTUnm/e0GXJ8JdigAu
VHTVItpcsN+W8rRSK09SWvgSWBekf4Tuh3I005bS0Q==
-----END PUBLIC KEY-----"""

_PREFIX = "bdlu2"

# 缓存 (是否放行, 缓存有效到的 unix 秒)；放行结果只缓存到密串 exp，过期后重新验签。
_cached: tuple[bool, float] | None = None


def _canonical_payload(payload) -> bytes:
    """与 license_server core/_license_sign.py::canonical_payload 字节级一致。"""
    return json.dumps(
        dict(payload), sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode("utf-8")


def _b64url_decode(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _verify_passphrase(raw: str) -> float | None:
    """验签成功且未过期 → 返回 exp（unix 秒）；任何格式/签名/过期/异常 → None（fail-close）。

    fail-close 语义要求本函数**绝不向上抛异常**：坏 base64、非对象 JSON、意外类型等
    一律兜住返回 None，否则会让受保护请求 500 而非干净 403。
    """
    try:
        prefix, payload_b64, sig_b64 = raw.split(".")
    except ValueError:
        logger.warning("BLADE_DEV_LICENSE_UNLOCK 格式非法（应为 bdlu2.<payload>.<sig>）")
        return None
    if prefix != _PREFIX:
        logger.warning("BLADE_DEV_LICENSE_UNLOCK 前缀非 %s，拒绝", _PREFIX)
        return None
    try:
        payload = json.loads(_b64url_decode(payload_b64))
        # 用 canonical 重算，防 payload 段被重排/加空格绕过（签名对 canonical 生效）
        VerifyingKey.from_pem(_PUBLIC_KEY_PEM).verify(
            _b64url_decode(sig_b64), _canonical_payload(payload)
        )
    except Exception as exc:  # noqa: BLE001 — fail-close 兜底，任何解析/验签异常都不得冒泡
        logger.warning("BLADE_DEV_LICENSE_UNLOCK 验签失败：%s", exc)
        return None
    exp = payload.get("exp") if isinstance(payload, dict) else None
    if not isinstance(exp, (int, float)) or isinstance(exp, bool) or exp <= time.time():
        logger.warning("BLADE_DEV_LICENSE_UNLOCK 已过期或 exp 非法（exp=%s），保持 fail-close", exp)
        return None
    return float(exp)


def is_dev_unlocked() -> bool:
    """license 门是否被开发旁路激活。

    结果缓存到密串的 exp（不是永久缓存 bool）：进程跨过 exp 后自动重新验签，过期即
    fail-close，不会因为长跑进程而一直放行（Codex review：exp 是安全属性，必须复查）。
    """
    global _cached
    now = time.time()
    if _cached is not None:
        unlocked, until = _cached
        if not unlocked or until > now:
            return unlocked
        # 已过缓存的 exp → 丢弃缓存，重新判定
        _cached = None
    if os.environ.get("BLADE_ENV", "").strip().lower() == "production":
        _cached = (False, 0.0)
        return False
    supplied = os.environ.get("BLADE_DEV_LICENSE_UNLOCK", "")
    if not supplied:
        _cached = (False, 0.0)
        return False
    exp = _verify_passphrase(supplied)
    if exp is None:
        _cached = (False, 0.0)
        return False
    _cached = (True, exp)
    logger.warning(
        "dev license unlock 生效——license 门旁路（仅存在于源码开发环境，镜像中无此代码路径）"
    )
    return True

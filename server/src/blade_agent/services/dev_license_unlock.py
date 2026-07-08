"""开发构建专用的 license 门旁路（spec 260707-license-fail-close，改动 F / §5A）。

本模块**不进任何镜像**：cicd/Dockerfile 与 Dockerfile.release 在 COPY 后立即删除
本文件，并在最终阶段断言 import 必须失败（剔除回归 = 构建失败）。交付盒子上不存在
这段代码，任何配置都无法激活；因此它不构成生产绕过面（design §5A.3）。

激活条件（三道互锁，全部满足才旁路 license 门，design §5A.2）：
1. 本模块存在（=源码开发环境，非镜像）；
2. BLADE_ENV != production；
3. 环境变量 BLADE_DEV_LICENSE_UNLOCK 的 SHA-256 与内置哈希一致
   （代码只存哈希：即使模块意外泄漏进镜像，镜像里也没有明文可用）。

明文只存在于仓库根的 dev.sh（Dockerfile 不 COPY 仓库根文件）。
"""

import hashlib
import hmac
import logging
import os

logger = logging.getLogger(__name__)

_PASSPHRASE_SHA256 = "b8bf801d3ba13b1272fcc802ff225711b8fa8d835c345345a903b1ebf2dc4985"

_cached: bool | None = None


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
    digest = hashlib.sha256(supplied.encode("utf-8")).hexdigest()
    _cached = hmac.compare_digest(digest, _PASSPHRASE_SHA256)
    if _cached:
        logger.warning(
            "dev license unlock 生效——license 门旁路（仅存在于源码开发环境，镜像中无此代码路径）"
        )
    else:
        logger.warning("BLADE_DEV_LICENSE_UNLOCK 已设置但校验不通过，license 门保持 fail-close")
    return _cached

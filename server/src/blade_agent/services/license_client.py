"""blade-oauth license API 客户端。

blade-agent 在每个已认证请求上校验整机证书状态（挂在鉴权入口
``authenticate_request``，见 server/deps_license.py）。证书是整机一张，
blade-oauth ``/api/v1/license/validate`` 返回全局 state，与调用方无关。

为避免每个请求都打一次 bo，按 token 缓存校验结果：TTL = 该 token 的剩余
有效期（封顶 ``_MAX_CACHE_TTL``）。语义上等于「每个登录会话校验一次」——
license 中途过期时，存量会话凭缓存的 valid 用到自己 token 过期那一刻，下次
校验拿到 invalid 即被拦（宽限到 token 过期）。
"""

from __future__ import annotations

import logging
import os
import threading
import time
from dataclasses import dataclass

import httpx
import jwt

logger = logging.getLogger(__name__)

_TIMEOUT = 5.0
# 无法从 token 解析出 exp 时的兜底缓存时长，也作为所有缓存的上限，
# 保证 license 状态变化最迟这么久后被下游感知。
_MAX_CACHE_TTL = 300.0
# 缓存条目数达此阈值时，写入前清理过期条目（轮换的登录 token 会不断新增 key）。
_CACHE_PRUNE_THRESHOLD = 128


@dataclass(frozen=True)
class LicenseValidateResult:
    state: str  # "valid" | "invalid" | "unknown"
    validate: bool
    message: str = ""


class LicenseCheckFailed(RuntimeError):
    pass


def _token_ttl(token: str | None) -> float:
    """token 剩余有效期（秒），封顶 _MAX_CACHE_TTL；无法解析则用兜底值。"""
    if not token:
        return _MAX_CACHE_TTL
    try:
        claims = jwt.decode(token, options={"verify_signature": False})
    except jwt.PyJWTError:
        return _MAX_CACHE_TTL
    exp = claims.get("exp")
    if not isinstance(exp, (int, float)):
        return _MAX_CACHE_TTL
    remaining = float(exp) - time.time()
    if remaining <= 0:
        return 0.0
    return min(remaining, _MAX_CACHE_TTL)


class LicenseClient:
    def __init__(
        self,
        base_url: str | None = None,
        service_token: str | None = None,
    ) -> None:
        self._base_url = (
            base_url or os.environ.get("BLADE_OAUTH_URL", "")
        ).rstrip("/")
        self._service_token = (
            service_token or os.environ.get("BLADE_AGENT_LICENSE_SERVICE_TOKEN", "")
        )
        # 缓存整机 license 校验结果；key 用登录 token（不同 token 各自计时）。
        self._lock = threading.Lock()
        self._cache: dict[str, tuple[float, LicenseValidateResult]] = {}

    def is_configured(self) -> bool:
        return bool(self._base_url)

    async def validate(self) -> LicenseValidateResult:
        if not self.is_configured():
            return LicenseValidateResult(state="unknown", validate=False, message="license client not configured")

        url = f"{self._base_url}/api/v1/license/validate"
        headers = {}
        if self._service_token:
            headers["Authorization"] = f"Bearer {self._service_token}"

        try:
            # trust_env=False：带 service token 的内部 bo 调用，别被部署/开发 shell 里的
            # HTTP(S)_PROXY 劫持去走代理——否则代理不可达会吞成 unknown 而 fail-open 放行。
            async with httpx.AsyncClient(timeout=_TIMEOUT, trust_env=False) as client:
                resp = await client.get(url, headers=headers)
        except httpx.HTTPError as exc:
            logger.warning("license validate network error (fail-open): %s", exc)
            return LicenseValidateResult(state="unknown", validate=False, message=str(exc))

        if resp.status_code in (401, 403):
            logger.error("license validate auth failed (%d), check BLADE_AGENT_LICENSE_SERVICE_TOKEN", resp.status_code)
            return LicenseValidateResult(state="invalid", validate=False, message=f"证书服务鉴权失败 (HTTP {resp.status_code})，请检查 BLADE_AGENT_LICENSE_SERVICE_TOKEN")

        if resp.status_code >= 500:
            logger.warning("license validate server error %d (fail-open)", resp.status_code)
            return LicenseValidateResult(state="unknown", validate=False, message=f"HTTP {resp.status_code}")

        if resp.status_code >= 400:
            logger.warning("license validate returned %d", resp.status_code)
            return LicenseValidateResult(state="invalid", validate=False, message=f"HTTP {resp.status_code}")

        data = resp.json()
        return LicenseValidateResult(
            state=data.get("state", "unknown"),
            validate=data.get("validate", False),
            message=data.get("message", ""),
        )

    async def _validate_cached(self, token: str | None) -> LicenseValidateResult:
        """带缓存的整机校验。unknown（fail-open）不缓存，下次请求会重试。"""
        cache_key = token or ""
        now = time.time()
        with self._lock:
            hit = self._cache.get(cache_key)
            if hit is not None and hit[0] > now:
                return hit[1]

        result = await self.validate()

        if result.state != "unknown":
            ttl = _token_ttl(token)
            if ttl > 0:
                with self._lock:
                    # 顺手清理已过期条目：缓存 key 是轮换的登录 token，否则
                    # 长跑进程会为每个见过的 token 永久留一条（过期 secret 也驻留内存）。
                    if len(self._cache) >= _CACHE_PRUNE_THRESHOLD:
                        for k in [k for k, (exp, _) in self._cache.items() if exp <= now]:
                            del self._cache[k]
                    self._cache[cache_key] = (now + ttl, result)
        return result

    async def require_valid_license(self, token: str | None = None) -> None:
        """整机 license 校验门。invalid → 抛 LicenseCheckFailed；unknown（bo 不可
        达）→ 放行（fail-open，避免 bo 抖动全站瘫）。token 用于缓存计时。"""
        result = await self._validate_cached(token)
        if result.state == "unknown":
            return
        if not result.validate:
            raise LicenseCheckFailed(result.message or "证书无效，服务不可用")


_default_client: LicenseClient | None = None


def get_license_client() -> LicenseClient:
    global _default_client
    if _default_client is None:
        _default_client = LicenseClient()
    return _default_client


def reset_license_client() -> None:
    global _default_client
    _default_client = None

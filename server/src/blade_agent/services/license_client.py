"""blade-oauth license API 客户端。

blade-agent 在每个已认证请求上校验整机证书状态（挂在鉴权入口
``authenticate_request``，见 server/deps_license.py）。证书是整机一张，
blade-oauth ``/api/v1/license/validate`` 返回全局 state，与调用方无关。

为避免每个请求都打一次 bo，按 token 缓存校验结果：TTL = 该 token 的剩余
有效期（封顶 ``_MAX_CACHE_TTL``）。语义上等于「每个登录会话校验一次」——
license 中途过期时，存量会话凭缓存的 valid 用到自己 token 过期那一刻，下次
校验拿到 invalid 即被拦（宽限到 token 过期）。

**fail-close 策略（spec 260707-license-fail-close）**：``unknown``（bo 不可达 /
5xx / 未配置）**默认拒**。唯一例外是"会话宽限"：若该 token 此前拿到过尚未过期的
``valid`` 缓存，则在 ``unknown`` 时沿用该缓存放行——只保护**已在线**会话不被 bo
抖动踢下线，**新会话**（无 valid 缓存）遇 ``unknown`` 直接拒。宽限上限即 valid
缓存自身的过期时刻 ``min(token exp, 上次 valid + _MAX_CACHE_TTL)``。
"""

from __future__ import annotations

import asyncio
import logging
import os
import threading
import time
from dataclasses import dataclass

import httpx
import jwt

from blade_agent.host.service_endpoints import optional_service_url

logger = logging.getLogger(__name__)

_TIMEOUT = 5.0
_HTTP_LIMITS = httpx.Limits(
    max_connections=50,
    max_keepalive_connections=20,
    keepalive_expiry=30.0,
)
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
        self._base_url = (base_url or optional_service_url("oauth") or "").rstrip("/")
        self._service_token = (
            service_token or os.environ.get("BLADE_AGENT_LICENSE_SERVICE_TOKEN", "")
        )
        # 缓存整机 license 校验结果；key 用登录 token（不同 token 各自计时）。
        self._lock = threading.Lock()
        self._cache: dict[str, tuple[float, LicenseValidateResult]] = {}
        self._http_client = httpx.AsyncClient(
            timeout=_TIMEOUT,
            trust_env=False,
            limits=_HTTP_LIMITS,
        )
        self._validate_inflight: asyncio.Task[LicenseValidateResult] | None = None
        self._validate_inflight_lock = threading.Lock()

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
            resp = await self._http_client.get(url, headers=headers)
        except httpx.HTTPError as exc:
            logger.warning("license validate 网络错误（unknown，交由 fail-close 判定）: %s", exc)
            return LicenseValidateResult(
                state="unknown", validate=False, message=f"证书服务不可达: {exc}"
            )

        if resp.status_code in (401, 403):
            logger.error("license validate auth failed (%d), check BLADE_AGENT_LICENSE_SERVICE_TOKEN", resp.status_code)
            return LicenseValidateResult(state="invalid", validate=False, message=f"证书服务鉴权失败 (HTTP {resp.status_code})，请检查 BLADE_AGENT_LICENSE_SERVICE_TOKEN")

        if resp.status_code >= 500:
            logger.warning("license validate server error %d（unknown，交由 fail-close 判定）", resp.status_code)
            return LicenseValidateResult(state="unknown", validate=False, message=f"证书服务异常 HTTP {resp.status_code}")

        if resp.status_code >= 400:
            logger.warning("license validate returned %d", resp.status_code)
            return LicenseValidateResult(state="invalid", validate=False, message=f"HTTP {resp.status_code}")

        data = resp.json()
        return LicenseValidateResult(
            state=data.get("state", "unknown"),
            validate=data.get("validate", False),
            message=data.get("message", ""),
        )

    async def aclose(self) -> None:
        await self._http_client.aclose()

    async def _validate_singleflight(self) -> LicenseValidateResult:
        """合并同一时刻的整机 license 回源，不改变各 token 的缓存期限。"""
        with self._validate_inflight_lock:
            task = self._validate_inflight
            if task is None or task.done():
                task = asyncio.create_task(self.validate())
                self._validate_inflight = task
        try:
            return await asyncio.shield(task)
        finally:
            if task.done():
                with self._validate_inflight_lock:
                    if self._validate_inflight is task:
                        self._validate_inflight = None

    def _cached_valid(self, token: str | None) -> LicenseValidateResult | None:
        """只读地取该 token 未过期的缓存结果（仅 valid 会被缓存，见下）。

        返回非 None 即表示该会话此前拿到过 valid 且尚在有效期内——这是"会话宽限"
        的凭据。不回源、不写缓存。
        """
        cache_key = token or ""
        now = time.time()
        with self._lock:
            hit = self._cache.get(cache_key)
            if hit is not None and hit[0] > now:
                return hit[1]
        return None

    async def _validate_cached(self, token: str | None) -> LicenseValidateResult:
        """带缓存的整机校验。

        缓存里只存 ``valid``：``unknown`` 从不缓存（下次请求会重试），``invalid``
        也不缓存（证书恢复后要立刻放行，不能被旧 invalid 挡住）。因此缓存命中
        必然是 valid，可直接作为宽限凭据。
        """
        cached = self._cached_valid(token)
        if cached is not None:
            return cached

        result = await self._validate_singleflight()

        # 只缓存 valid：unknown 是"暂不确定"，invalid 要允许证书恢复后立刻翻正。
        if result.state == "valid":
            now = time.time()
            ttl = _token_ttl(token)
            if ttl > 0:
                cache_key = token or ""
                with self._lock:
                    # 顺手清理已过期条目：缓存 key 是轮换的登录 token，否则
                    # 长跑进程会为每个见过的 token 永久留一条（过期 secret 也驻留内存）。
                    if len(self._cache) >= _CACHE_PRUNE_THRESHOLD:
                        for k in [k for k, (exp, _) in self._cache.items() if exp <= now]:
                            del self._cache[k]
                    self._cache[cache_key] = (now + ttl, result)
        return result

    async def require_valid_license(self, token: str | None = None) -> None:
        """整机 license 校验门（fail-close，spec 260707-license-fail-close）。

        - ``valid`` → 放行；
        - ``invalid`` → 抛 ``LicenseCheckFailed``；
        - ``unknown``（bo 不可达 / 5xx / 未配置）→ **默认拒**。

        开发旁路（改动 F / design §5A）：``dev_license_unlock`` 模块存在（仅源码环境，
        镜像构建时剔除并断言）且三道互锁通过时直接放行——四道门（HTTP×2 + socketio×2）
        都汇聚到本方法，此处是唯一咽喉。

        会话宽限由缓存本身承载：``_validate_cached`` 只缓存 valid，故只要该 token 有
        未过期的 valid 缓存，第一步就命中并返回 valid（放行），根本不会回源拿到
        unknown。宽限窗 = valid 缓存的有效期 ``min(token exp, 上次 valid +
        _MAX_CACHE_TTL)``。缓存过期后回源，bo 仍不可达 → unknown → 拒。即：已在线
        会话被 bo 抖动短暂遮蔽时不掉线，新会话（无 valid 缓存）遇 bo 不可达直接拒。
        """
        if _dev_unlocked():
            return
        result = await self._validate_cached(token)
        if result.state == "valid" and result.validate:
            return
        if result.state == "invalid":
            raise LicenseCheckFailed(result.message or "证书无效，服务不可用")
        # state == unknown 且无 valid 缓存可命中（否则上面已 return）→ fail-close。
        if result.state == "unknown":
            logger.warning("license unknown 且无宽限凭据，fail-close 拒绝：%s", result.message)
        raise LicenseCheckFailed(
            result.message or "证书服务不可达，且无有效宽限凭据，拒绝访问"
        )


def _dev_unlocked() -> bool:
    """开发构建专用旁路（design §5A）。模块被镜像构建剔除 → ImportError → 恒 False。"""
    try:
        from blade_agent.services.dev_license_unlock import is_dev_unlocked
    except ImportError:
        return False
    return is_dev_unlocked()


_default_client: LicenseClient | None = None


def get_license_client() -> LicenseClient:
    global _default_client
    if _default_client is None:
        _default_client = LicenseClient()
    return _default_client


def reset_license_client() -> None:
    global _default_client
    _default_client = None


async def close_license_client() -> None:
    global _default_client
    client = _default_client
    _default_client = None
    if client is not None:
        await client.aclose()

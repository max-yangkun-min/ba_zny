"""blade-oauth license API 客户端。

blade-agent 通过此客户端在 session 创建时校验证书状态，
提供比 OAuth 层更友好的错误信息。
"""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass

import httpx

logger = logging.getLogger(__name__)

_TIMEOUT = 5.0


@dataclass(frozen=True)
class LicenseValidateResult:
    state: str  # "valid" | "invalid" | "unknown"
    validate: bool
    message: str = ""


class LicenseCheckFailed(RuntimeError):
    pass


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

    def is_configured(self) -> bool:
        return bool(self._base_url)

    def validate(self) -> LicenseValidateResult:
        if not self.is_configured():
            return LicenseValidateResult(state="unknown", validate=False, message="license client not configured")

        url = f"{self._base_url}/api/v1/license/validate"
        headers = {}
        if self._service_token:
            headers["Authorization"] = f"Bearer {self._service_token}"

        try:
            resp = httpx.get(url, headers=headers, timeout=_TIMEOUT)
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

    def require_valid_license(self) -> None:
        result = self.validate()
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

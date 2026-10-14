"""Blade service endpoint configuration shared by host and server layers."""

from __future__ import annotations

import json
import logging
import os
import re
import threading
from ipaddress import IPv4Address, IPv6Address
from pathlib import Path
from typing import Final, Literal, TypeAlias
from urllib.parse import urlsplit

import httpx

logger = logging.getLogger(__name__)

ServiceName: TypeAlias = Literal[
    "os",
    "hub",
    "agent",
    "oauth",
    "llmGateway",
    "gitea",
    "tile",
    "sandbox",
]

SERVICE_NAMES: Final[tuple[ServiceName, ...]] = (
    "os",
    "hub",
    "agent",
    "oauth",
    "llmGateway",
    "gitea",
    "tile",
    "sandbox",
)
DEFAULT_PUBLIC_ENDPOINTS_PATH: Final = Path("/etc/blade/endpoints.json")

_SERVICE_ENV_NAMES: Final[dict[ServiceName, str]] = {
    "os": "BLADE_SERVICE_OS_URL",
    "hub": "BLADE_SERVICE_HUB_URL",
    "agent": "BLADE_SERVICE_AGENT_URL",
    "oauth": "BLADE_SERVICE_OAUTH_URL",
    "llmGateway": "BLADE_SERVICE_LLM_GATEWAY_URL",
    "gitea": "BLADE_SERVICE_GITEA_URL",
    "tile": "BLADE_SERVICE_TILE_URL",
    # blade-sandbox 是 gRPC 服务，target 形如 "127.0.0.1:9090"，不是 http(s):// URL——
    # 见下面 _GRPC_SERVICE_NAMES，跳过 URL 校验，也从不进公开投影。
    "sandbox": "BLADE_SERVICE_SANDBOX_URL",
}

_GRPC_SERVICE_NAMES: Final[frozenset[ServiceName]] = frozenset({"sandbox"})

_warned_runtime_messages: set[str] = set()
_warning_lock = threading.Lock()


class ServiceNotConfigured(RuntimeError):
    """Raised when a required Blade service endpoint is absent."""

    def __init__(self, name: ServiceName) -> None:
        self.name = name
        super().__init__(f"Blade service '{name}' is not configured")


class PublicEndpointsError(RuntimeError):
    """Raised when the browser-visible endpoint document is invalid."""


def _normalize_url(value: str) -> str:
    return value.strip().rstrip("/")


def _warn_runtime_once(key: str, message: str) -> None:
    with _warning_lock:
        if key in _warned_runtime_messages:
            return
        _warned_runtime_messages.add(key)
    logger.warning(message)


def optional_service_url(name: ServiceName) -> str | None:
    """Return one internal service URL without deriving hosts or ports.

    ``name`` in ``_GRPC_SERVICE_NAMES`` (currently only "sandbox") skips the
    http(s)://  URL validation below — a gRPC target is "host:port", not a URL.
    """

    env_name = _SERVICE_ENV_NAMES[name]
    configured = _normalize_url(os.environ.get(env_name, ""))
    if not configured:
        return None
    if name in _GRPC_SERVICE_NAMES:
        return configured
    return _validate_service_url(configured, field=env_name)


def service_url(name: ServiceName) -> str:
    value = optional_service_url(name)
    if value is None:
        raise ServiceNotConfigured(name)
    return value


def internal_service_urls() -> dict[ServiceName, str]:
    """Return the configured internal projection in stable service-name order."""

    services: dict[ServiceName, str] = {}
    for name in SERVICE_NAMES:
        value = optional_service_url(name)
        if value:
            services[name] = value
    return services


def _validate_service_url(value: object, *, field: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise PublicEndpointsError(f"{field} 必须是非空字符串")
    normalized = _normalize_url(value)
    if "\\" in normalized:
        raise PublicEndpointsError(f"{field} 不能包含反斜杠")
    if "?" in normalized or "#" in normalized:
        raise PublicEndpointsError(f"{field} 不能包含 query 或 fragment 分隔符")
    try:
        httpx.URL(normalized)
    except httpx.InvalidURL as exc:
        raise PublicEndpointsError(
            f"{field} 必须是浏览器可解析的有效的 HTTP(S) URL"
        ) from exc
    try:
        parsed = urlsplit(normalized)
        port = parsed.port
    except ValueError as exc:
        raise PublicEndpointsError(f"{field} 必须是有效的 HTTP(S) URL") from exc
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise PublicEndpointsError(f"{field} 必须是完整的 HTTP(S) URL")
    if port is not None and port > 65535:
        raise PublicEndpointsError(f"{field} 端口超出范围")
    if parsed.username is not None or parsed.password is not None:
        raise PublicEndpointsError(f"{field} 不能包含账号信息")
    _validate_service_hostname(
        parsed.hostname,
        bracketed=parsed.netloc.startswith("["),
        field=field,
    )
    return normalized


def _validate_service_hostname(
    hostname: str, *, bracketed: bool, field: str
) -> None:
    if bracketed:
        try:
            IPv6Address(hostname)
        except ValueError as exc:
            raise PublicEndpointsError(f"{field} 必须使用有效的 IPv6 地址") from exc
        return

    try:
        ascii_hostname = hostname.encode("idna").decode("ascii")
    except UnicodeError as exc:
        raise PublicEndpointsError(f"{field} 主机名无效") from exc
    if not re.fullmatch(r"[A-Za-z0-9._-]+", ascii_hostname):
        raise PublicEndpointsError(f"{field} 主机名包含浏览器不支持的字符")
    if ascii_hostname.endswith(".."):
        raise PublicEndpointsError(f"{field} 主机名无效")
    labels = ascii_hostname.rstrip(".").split(".")
    if not labels or any(not label or len(label) > 63 for label in labels):
        raise PublicEndpointsError(f"{field} 主机名无效")
    if labels[-1].isdigit():
        try:
            ipv4 = IPv4Address(ascii_hostname)
        except ValueError as exc:
            raise PublicEndpointsError(f"{field} 必须使用标准 IPv4 地址") from exc
        if str(ipv4) != ascii_hostname:
            raise PublicEndpointsError(f"{field} 必须使用标准 IPv4 地址")
    for label in labels:
        if not label.lower().startswith("xn--"):
            continue
        try:
            decoded = label.encode("ascii").decode("idna")
            roundtrip = decoded.encode("idna").decode("ascii")
        except UnicodeError as exc:
            raise PublicEndpointsError(f"{field} punycode 主机名无效") from exc
        if roundtrip.lower() != label.lower():
            raise PublicEndpointsError(f"{field} punycode 主机名无效")


def validate_public_endpoints(payload: object) -> dict[str, object]:
    if not isinstance(payload, dict):
        raise PublicEndpointsError("endpoints.json 顶层必须是对象")
    if "services" not in payload:
        raise PublicEndpointsError("endpoints.json 缺少 services 对象")
    raw_services = payload["services"]
    if not isinstance(raw_services, dict):
        raise PublicEndpointsError("services 必须是对象")
    services: dict[str, str] = {}
    for raw_name, value in raw_services.items():
        name = str(raw_name)
        normalized = _validate_service_url(value, field=f"services.{name}")
        if name == "agent" and urlsplit(normalized).path not in {"", "/"}:
            raise PublicEndpointsError("services.agent 必须是 origin，不能包含路径")
        services[name] = normalized
    document = dict(payload)
    document["services"] = services
    return document


def _read_public_endpoints(path: Path) -> dict[str, object]:
    if not path.is_file():
        raise PublicEndpointsError(f"公开端点配置文件不存在: {path}")
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise PublicEndpointsError(f"无法读取公开端点配置: {path}: {exc}") from exc
    return validate_public_endpoints(payload)


def load_public_endpoints() -> dict[str, object]:
    """Load browser-visible endpoints, never projecting internal URLs in production."""

    if DEFAULT_PUBLIC_ENDPOINTS_PATH.is_file():
        return _read_public_endpoints(DEFAULT_PUBLIC_ENDPOINTS_PATH)
    if os.environ.get("BLADE_ENV", "").strip().lower() == "production":
        raise PublicEndpointsError(
            f"生产环境缺少公开端点配置文件: {DEFAULT_PUBLIC_ENDPOINTS_PATH}"
        )

    services: dict[str, str] = {}
    for name in SERVICE_NAMES:
        if name in _GRPC_SERVICE_NAMES:
            continue  # blade-sandbox 从不面向浏览器暴露，不进公开投影
        value = optional_service_url(name)
        if value:
            services[name] = value
    _warn_runtime_once(
        "development-public-endpoints-projection",
        f"{DEFAULT_PUBLIC_ENDPOINTS_PATH} 不存在；非生产环境临时从服务环境变量投影 /config.json",
    )
    return validate_public_endpoints({"services": services})


def validate_service_endpoints_at_startup() -> None:
    internal_service_urls()
    load_public_endpoints()


def public_service_url(name: ServiceName) -> str | None:
    services = load_public_endpoints()["services"]
    assert isinstance(services, dict)
    value = services.get(name)
    return value if isinstance(value, str) else None


def public_service_urls() -> dict[ServiceName, str]:
    """Return the known browser projection without exposing shared future fields."""

    raw_services = load_public_endpoints()["services"]
    assert isinstance(raw_services, dict)
    return {
        name: value
        for name in SERVICE_NAMES
        if isinstance((value := raw_services.get(name)), str)
    }

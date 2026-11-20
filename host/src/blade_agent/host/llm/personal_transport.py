from __future__ import annotations

import asyncio
import ipaddress
import socket
from urllib.request import getproxies_environment, proxy_bypass_environment

import httpcore
import httpx

_BLOCKED_NAMES = {"localhost", "host.docker.internal", "gateway.docker.internal"}
_ZERO_NETWORK = ipaddress.ip_network("0.0.0.0/8")


def blocked_host(host: str) -> bool:
    normalized = host.lower().rstrip(".")
    try:
        address = ipaddress.ip_address(normalized)
    except ValueError:
        return normalized in _BLOCKED_NAMES or normalized.endswith(".localhost")
    if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
        address = address.ipv4_mapped
    return (
        address.is_loopback
        or address.is_link_local
        or address.is_unspecified
        or address in _ZERO_NETWORK
    )


def validate_url(address: str) -> httpx.URL:
    parsed = httpx.URL(address)
    if parsed.scheme not in {"http", "https"} or not parsed.host or blocked_host(parsed.host):
        raise ValueError("模型服务或代理必须使用有效的 HTTP 或 HTTPS 地址，且不能指向本机或平台内部地址")
    return parsed


def endpoint(base: str, path: str) -> httpx.URL:
    url = validate_url(base)
    return url.copy_with(raw_path=url.raw_path.partition(b"?")[0].rstrip(b"/") + path.encode()
                         + (b"?" + url.query if url.query else b""))


def _proxy(base: str, explicit: str) -> httpx.URL | None:
    target = validate_url(base)
    if explicit:
        return validate_url(explicit)
    proxies = getproxies_environment()
    if proxy_bypass_environment(target.netloc.decode(), proxies):
        return None
    proxy = proxies.get(target.scheme)
    if not proxy:
        return None
    return httpx.URL(proxy if "://" in proxy else f"http://{proxy}")


def _addresses(host: str, entries: list) -> list[str]:
    if blocked_host(host):
        raise httpcore.ConnectError("不能连接本机或平台内部地址")
    targets = list(dict.fromkeys(entry[4][0] for entry in entries if not blocked_host(entry[4][0])))
    if not targets:
        raise httpcore.ConnectError("模型服务地址没有允许连接的 IP")
    return targets


class _SyncBackend(httpcore.SyncBackend):
    def connect_tcp(self, host, port, timeout=None, local_address=None, socket_options=None):
        try:
            entries = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except OSError as error:
            raise httpcore.ConnectError(str(error)) from error
        last_error = None
        for address in _addresses(host, entries):
            try:
                return super().connect_tcp(address, port, timeout, local_address, socket_options)
            except (httpcore.ConnectError, httpcore.ConnectTimeout) as error:
                last_error = error
        raise httpcore.ConnectError("无法连接模型服务") from last_error


class _AsyncBackend(httpcore.AnyIOBackend):
    async def connect_tcp(self, host, port, timeout=None, local_address=None, socket_options=None):
        try:
            entries = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except OSError as error:
            raise httpcore.ConnectError(str(error)) from error
        last_error = None
        for address in _addresses(host, entries):
            try:
                return await super().connect_tcp(address, port, timeout, local_address, socket_options)
            except (httpcore.ConnectError, httpcore.ConnectTimeout) as error:
                last_error = error
        raise httpcore.ConnectError("无法连接模型服务") from last_error


def sync_transport(base: str, proxy: str, verify: bool) -> httpx.HTTPTransport:
    selected = _proxy(base, proxy)
    transport = httpx.HTTPTransport(proxy=selected, verify=verify)
    if proxy or selected is None:
        transport._pool._network_backend = _SyncBackend()
    return transport


def async_transport(base: str, proxy: str, verify: bool) -> httpx.AsyncHTTPTransport:
    selected = _proxy(base, proxy)
    transport = httpx.AsyncHTTPTransport(proxy=selected, verify=verify)
    if proxy or selected is None:
        transport._pool._network_backend = _AsyncBackend()
    return transport

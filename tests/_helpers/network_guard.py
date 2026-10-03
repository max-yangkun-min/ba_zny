"""Opt-in Python network isolation for the offline test matrix.

This is process-local. It does not claim to sandbox Go or other subprocesses;
those process tests must use their own explicit local-server fixtures.
"""
from __future__ import annotations

import ipaddress
import socket
import sys

_violations: list[str] = []
_installed = False


def _check_host(host: object) -> None:
    if host is None or host == "":
        return  # Passive/local socket setup, not a remote destination.
    if isinstance(host, bytes):
        host = host.decode("ascii", errors="replace")
    value = str(host).lower()
    if value in {"localhost", "localhost."}:
        return
    try:
        address = ipaddress.ip_address(value)
        if address.is_loopback:
            return
        if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped and address.ipv4_mapped.is_loopback:
            return
    except ValueError:
        pass
    message = f"External network blocked before DNS/connect/send: {value}"
    _violations.append(message)
    raise AssertionError(message)


def _audit(event: str, args: tuple) -> None:
    if event in {"socket.getaddrinfo", "socket.gethostbyname", "socket.gethostbyaddr"}:
        _check_host(args[0])
    elif event == "socket.getnameinfo":
        _check_host(args[0][0])
    elif event in {"socket.connect", "socket.sendto"}:
        sock, address = args[0], args[1]
        if sock.family in {socket.AF_INET, socket.AF_INET6}:
            _check_host(address[0])


def install() -> None:
    global _installed
    if not _installed:
        sys.addaudithook(_audit)
        _installed = True


def take_violations() -> list[str]:
    found = list(_violations)
    _violations.clear()
    return found


class _MetadataHTTPGuard:
    """Fail before a socket transport is created for undeclared model probes."""
    def __init__(self):
        import httpx
        self._httpx = httpx

    def __getattr__(self, name):
        return getattr(self._httpx, name)

    def _request(self, method, url, **kwargs):
        host = self._httpx.URL(url).host
        local = host in {"localhost", "localhost."}
        try:
            local = local or ipaddress.ip_address(host).is_loopback
        except ValueError:
            pass
        if local:
            # Explicit loopback wire fixtures still exercise the real transport.
            return getattr(self._httpx, method.lower())(url, **kwargs)

        def blocked(request):
            message = f"Undeclared external model metadata request: {request.method} {request.url.host}{request.url.path}"
            _violations.append(message)
            raise AssertionError(message)

        settings = {key: kwargs.pop(key) for key in ("verify", "timeout") if key in kwargs}
        with self._httpx.Client(transport=self._httpx.MockTransport(blocked), trust_env=False, **settings) as client:
            return client.request(method, url, **kwargs)

    def get(self, url, **kwargs):
        return self._request("GET", url, **kwargs)

    def post(self, url, **kwargs):
        return self._request("POST", url, **kwargs)


def install_metadata_transport_guards() -> None:
    # Only these producer modules are scoped; not the global HTTPX package and
    # not the production model client. Explicit per-test mocks override them.
    from blade_agent.host.llm import config, model_capabilities
    guard = _MetadataHTTPGuard()
    config.httpx = guard
    model_capabilities.httpx = guard


_http_transport_installed = False


def _is_loopback_host(host: str) -> bool:
    if host.lower() in {"localhost", "localhost."}:
        return True
    try:
        address = ipaddress.ip_address(host)
        return address.is_loopback or bool(isinstance(address, ipaddress.IPv6Address)
                                          and address.ipv4_mapped and address.ipv4_mapped.is_loopback)
    except ValueError:
        return False


def install_http_transport_guards() -> None:
    """Block real HTTPX network transports, leaving MockTransport untouched."""
    global _http_transport_installed
    if _http_transport_installed:
        return
    import httpx
    sync_request = httpx.HTTPTransport.handle_request
    async_request = httpx.AsyncHTTPTransport.handle_async_request

    def check(request):
        if _is_loopback_host(request.url.host):
            return
        message = f"External network blocked before HTTP transport: {request.method} {request.url.host}{request.url.path}"
        _violations.append(message)
        raise AssertionError(message)

    def sync_handle(transport, request):
        check(request)
        return sync_request(transport, request)

    async def async_handle(transport, request):
        check(request)
        return await async_request(transport, request)

    httpx.HTTPTransport.handle_request = sync_handle
    httpx.AsyncHTTPTransport.handle_async_request = async_handle
    _http_transport_installed = True

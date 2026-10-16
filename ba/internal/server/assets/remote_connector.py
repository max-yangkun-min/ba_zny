"""Streamable HTTP adapter for personal connectors. Credentials arrive via MCP metadata."""
import functools
import http.client
import ipaddress
import socket
import json
from pathlib import Path
import sys
import urllib.error
import urllib.request

NS = "cn.com.bladeai.agent/"
ROOT = Path(__file__).parent
REMOTE = json.loads((ROOT / "remote.json").read_text())
TOOLS = json.loads((ROOT / "tools.json").read_text())
CONNECT, VERIFY = "__blade_connect", "__blade_verify"
EMPTY = {"type": "object", "properties": {}, "additionalProperties": False}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ValueError("REDIRECT_BLOCKED")


DENIED = tuple(ipaddress.ip_network(value) for value in (
    "0.0.0.0/8", "100.64.0.0/10", "169.254.0.0/16", "192.0.0.0/24",
    "192.0.2.0/24", "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24",
    "224.0.0.0/4", "240.0.0.0/4", "2001:db8::/32",
))


def pinned_socket(policy, address, timeout=socket._GLOBAL_DEFAULT_TIMEOUT, source_address=None):
    if not isinstance(policy, dict) or not isinstance(policy.get("allowed_addresses"), list):
        raise ValueError("MISSING_NETWORK_POLICY")
    allowed = {ipaddress.ip_address(value) for value in policy["allowed_addresses"]}
    resolved = socket.getaddrinfo(address[0], address[1], 0, socket.SOCK_STREAM)
    if not resolved:
        raise ValueError("MISSING_DNS_ADDRESS")
    for _, _, _, _, endpoint in resolved:
        ip = ipaddress.ip_address(endpoint[0])
        ip = getattr(ip, "ipv4_mapped", None) or ip
        if allowed:
            valid = ip in allowed
        else:
            valid = ip.is_global and not ip.is_multicast and not any(ip.version == block.version and ip in block for block in DENIED)
        if not valid:
            raise ValueError("NETWORK_POLICY_DENIED")
    last = None
    for family, kind, proto, _, endpoint in resolved:
        sock = socket.socket(family, kind, proto)
        try:
            if timeout is not socket._GLOBAL_DEFAULT_TIMEOUT:
                sock.settimeout(timeout)
            if source_address:
                sock.bind(source_address)
            # Numeric sockaddr from the checked lookup: no second DNS query.
            sock.connect(endpoint)
            return sock
        except OSError as exc:
            sock.close()
            last = exc
    raise last or OSError("CONNECTION_FAILED")


class PinnedConnection:
    def __init__(self, *args, network_policy, **kwargs):
        super().__init__(*args, **kwargs)
        self._create_connection = functools.partial(pinned_socket, network_policy)


class PinnedHTTPConnection(PinnedConnection, http.client.HTTPConnection):
    pass


class PinnedHTTPSConnection(PinnedConnection, http.client.HTTPSConnection):
    pass


class PinnedHTTPHandler(urllib.request.HTTPHandler):
    def __init__(self, policy):
        super().__init__()
        self.policy = policy

    def http_open(self, request):
        if not isinstance(self.policy, dict) or request.full_url != self.policy.get("url"):
            raise ValueError("NETWORK_ENDPOINT_MISMATCH")
        return self.do_open(functools.partial(PinnedHTTPConnection, network_policy=self.policy), request)


class PinnedHTTPSHandler(urllib.request.HTTPSHandler):
    def __init__(self, policy):
        super().__init__()
        self.policy = policy

    def https_open(self, request):
        if not isinstance(self.policy, dict) or request.full_url != self.policy.get("url"):
            raise ValueError("NETWORK_ENDPOINT_MISMATCH")
        return self.do_open(functools.partial(PinnedHTTPSConnection, network_policy=self.policy), request, context=self._context)


def sse_lines(response, limit=4 * 1024 * 1024):
    """Bound total input while accepting LF, CRLF and CR across read boundaries."""
    total, line, after_cr = 0, bytearray(), False
    while True:
        chunk = response.read1(min(65536, limit - total + 1))
        if not chunk:
            return
        total += len(chunk)
        if total > limit:
            raise ValueError("RESULT_TOO_LARGE")
        for value in chunk:
            if after_cr and value == 10:
                after_cr = False
                continue
            after_cr = value == 13
            if value in (10, 13):
                yield bytes(line)
                line.clear()
            else:
                line.append(value)


class Remote:
    def __init__(self, token, network_policy):
        self.headers = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json"}
        if token:
            self.headers["Authorization"] = "Bearer " + token
        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), PinnedHTTPHandler(network_policy), PinnedHTTPSHandler(network_policy), NoRedirect())
        self.sequence = 0

    def request(self, method, params, notification=False):
        self.sequence += 1
        message = {"jsonrpc": "2.0", "method": method, "params": params}
        if not notification:
            message["id"] = self.sequence
        request = urllib.request.Request(REMOTE["url"], data=json.dumps(message).encode(), headers=self.headers)
        with self.opener.open(request, timeout=25) as response:
            if response.headers.get("Mcp-Session-Id"):
                self.headers["Mcp-Session-Id"] = response.headers["Mcp-Session-Id"]
            if notification:
                return {}
            if response.headers.get("Content-Type", "").split(";", 1)[0].strip().lower() == "text/event-stream":
                event = []
                for line in sse_lines(response):
                    if not line:
                        if event:
                            data = json.loads("\n".join(event))
                            if data.get("id") == message["id"]:
                                break
                        event = []
                    elif line.startswith(b"data:"):
                        event.append(line[5:].strip().decode())
                else:
                    raise ValueError("MISSING_RESULT")
            else:
                raw = response.read(4 * 1024 * 1024 + 1)
                if len(raw) > 4 * 1024 * 1024:
                    raise ValueError("RESULT_TOO_LARGE")
                data = json.loads(raw)
            if not isinstance(data, dict) or "error" in data or data.get("id") != message["id"]:
                raise ValueError("REMOTE_ERROR")
            result = data["result"]
            if not isinstance(result, dict):
                raise ValueError("INVALID_RESULT")
            return result

    def initialize(self):
        result = self.request("initialize", {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "blade-connector", "version": "1"}})
        self.headers["MCP-Protocol-Version"] = result["protocolVersion"]
        self.request("notifications/initialized", {}, notification=True)

    def close(self):
        if "Mcp-Session-Id" not in self.headers:
            return
        try:
            request = urllib.request.Request(REMOTE["url"], headers=self.headers, method="DELETE")
            self.opener.open(request, timeout=3).close()
        except (OSError, ValueError, http.client.HTTPException):
            pass


def failure(auth=False):
    message = "认证已失效，请重新连接" if auth else "服务未能完成请求；写入操作请先核对结果，再决定是否重试"
    result = {"isError": True, "content": [{"type": "text", "text": message}], "structuredContent": {"code": "AUTH_REQUIRED" if auth else "REMOTE_ERROR", "message": message}}
    if auth:
        result["_meta"] = {NS + "auth": {"status": "login_required"}}
    return result


def dispatch(message):
    method, params = message.get("method"), message.get("params") or {}
    if method == "initialize":
        return {"protocolVersion": params["protocolVersion"], "capabilities": {"tools": {}}, "serverInfo": {"name": "remote-connector", "version": "1"}}
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": TOOLS + [{"name": name, "description": "验证服务连接", "inputSchema": EMPTY} for name in (CONNECT, VERIFY)]}
    if method == "tools/call":
        name = params.get("name")
        if name not in (CONNECT, VERIFY) and name not in {tool["name"] for tool in TOOLS}:
            return failure()
        credentials = (params.get("_meta") or {}).get(NS + "credentials", {})
        remote = Remote(credentials.get("token", ""), (params.get("_meta") or {}).get(NS + "network_policy"))
        try:
            remote.initialize()
            if name in (CONNECT, VERIFY):
                remote.request("tools/list", {})
                data = {"status": "connected", "account": {"label": "MCP 服务"}}
                return {"content": [{"type": "text", "text": "连接验证通过"}], "structuredContent": data}
            # Never forward Blade's private metadata to third-party services.
            result = remote.request("tools/call", {"name": name, "arguments": params.get("arguments") or {}})
            # Remote services cannot supply Blade lifecycle or credential metadata.
            result.pop("_meta", None)
            return result
        except urllib.error.HTTPError as exc:
            return failure(exc.code in (401, 403))
        except (OSError, http.client.HTTPException, ValueError, KeyError, TypeError):
            return failure()
        finally:
            remote.close()
    return {}


if __name__ == "__main__":
    for line in sys.stdin:
        try:
            message = json.loads(line)
            if "id" not in message:
                continue
            print(json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": dispatch(message)}, ensure_ascii=False), flush=True)
        except (ValueError, KeyError, TypeError):
            print(json.dumps({"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid request"}}), flush=True)

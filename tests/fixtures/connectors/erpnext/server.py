"""ERPNext connector. Standard-library stdio MCP; no saved credentials."""

import hashlib
import http.client
import http.cookiejar
import json
import sys
import urllib.error
import urllib.parse
import urllib.request

NS = "cn.com.bladeai.agent/"
EMPTY = {"type": "object", "properties": {}, "additionalProperties": False}
TOOLS = [
    {"name": "connection_connect", "description": "登录 ERPNext 并验证当前账号", "inputSchema": EMPTY},
    {"name": "connection_verify", "description": "验证已有登录状态", "inputSchema": EMPTY},
    {"name": "connection_disconnect", "description": "退出 ERPNext 登录", "inputSchema": EMPTY},
    {
        "name": "purchase_orders_list",
        "description": "查询 ERPNext 采购订单列表",
        "inputSchema": {
            "type": "object", "properties": {"limit": {"type": "integer", "minimum": 1, "maximum": 50}},
            "additionalProperties": False,
        },
    },
    {
        "name": "todo_create", "description": "在 ERPNext 创建待办任务",
        "inputSchema": {
            "type": "object", "properties": {"description": {"type": "string", "minLength": 1, "maxLength": 500}},
            "required": ["description"], "additionalProperties": False,
        },
    },
]


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, "Redirect refused", headers, fp)


class ERP:
    def __init__(self, credentials, state):
        self.credentials = credentials
        url = urllib.parse.urlsplit(credentials.get("base_url", ""))
        if url.scheme not in ("http", "https") or not url.hostname or url.username or url.password:
            raise ValueError("INVALID_ADDRESS")
        self.base = urllib.parse.urlunsplit((url.scheme, url.netloc, url.path.rstrip("/"), "", ""))
        self.jar = http.cookiejar.CookieJar()
        self.client = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(self.jar), NoRedirect())
        self.origin = f"{url.scheme}://{url.hostname.lower()}:{url.port or (443 if url.scheme == 'https' else 80)}{url.path.rstrip('/')}"
        binding = [self.origin, credentials.get("username", ""), credentials.get("password", "")]
        self.credentials_digest = hashlib.sha256(json.dumps(binding, ensure_ascii=False).encode()).hexdigest()
        self.saved_cookie = state.get("cookie", "") if state.get("origin") == self.origin and state.get("credentials_digest") == self.credentials_digest else ""

    def request(self, method, path, data=None, query=None):
        url = self.base + path
        if query:
            url += "?" + urllib.parse.urlencode(query)
        headers = {"Accept": "application/json"}
        if self.saved_cookie:
            headers["Cookie"] = self.saved_cookie
        raw = None
        if data is not None:
            raw = json.dumps(data).encode()
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(url, data=raw, headers=headers, method=method)
        with self.client.open(request, timeout=15) as response:
            raw = response.read(1024 * 1024 + 1)
            if len(raw) > 1024 * 1024:
                raise ValueError("RESULT_TOO_LARGE")
            return json.loads(raw)

    def connect(self):
        self.saved_cookie = ""
        self.request("POST", "/api/method/login", {"usr": self.credentials["username"], "pwd": self.credentials["password"]})
        return self.verify()

    def verify(self):
        response = self.request("GET", "/api/method/frappe.auth.get_logged_user")
        if not isinstance(response, dict) or not isinstance(response.get("message"), str):
            raise ValueError("INVALID_RESPONSE")
        user = response["message"]
        if not user or user == "Guest":
            raise ValueError("AUTH_REQUIRED")
        return {"status": "connected", "account": {"label": user}}

    def state(self):
        cookies = dict(part.strip().split("=", 1) for part in self.saved_cookie.split(";") if "=" in part)
        cookies.update({c.name: c.value for c in self.jar})
        return {"cookie": "; ".join(f"{name}={value}" for name, value in cookies.items()), "origin": self.origin, "credentials_digest": self.credentials_digest}


def call(name, args, meta):
    erp = ERP(meta.get(NS + "credentials", {}), meta.get(NS + "connection_state", {}))
    if name == "connection_connect":
        data = erp.connect()
    elif name == "connection_verify":
        data = erp.verify()
    elif name == "connection_disconnect":
        erp.request("POST", "/api/method/logout")
        return {"content": [], "structuredContent": {"status": "disconnected"}}
    elif name == "purchase_orders_list":
        data = erp.request("GET", "/api/resource/Purchase%20Order", query={
            "fields": json.dumps(["name", "supplier", "transaction_date", "status", "grand_total"]),
            "limit_page_length": args.get("limit", 10),
        })
    elif name == "todo_create":
        data = erp.request("POST", "/api/resource/ToDo", {"description": args["description"]})
    else:
        raise ValueError("UNKNOWN_OPERATION")
    return {"content": [{"type": "text", "text": json.dumps(data, ensure_ascii=False)}], "structuredContent": data, "_meta": {NS + "connection_state": erp.state()}}


def failure(code):
    messages = {
        "AUTH_REQUIRED": "认证失败或登录已过期，请重新连接",
        "FORBIDDEN": "当前账号没有执行该操作的权限",
        "UNREACHABLE": "暂时无法访问 ERPNext 站点",
        "OUTCOME_UNKNOWN": "请求结果未知，请先到 ERPNext 核对，勿直接重复创建",
        "BUSINESS_ERROR": "ERPNext 未能完成该操作，请核对输入",
        "INVALID_ADDRESS": "请填写有效的 ERPNext 站点地址",
    }
    result = {"isError": True, "content": [{"type": "text", "text": messages.get(code, "连接器无法完成该操作")}], "structuredContent": {"code": code, "message": messages.get(code, "连接器无法完成该操作")}}
    if code == "AUTH_REQUIRED":
        result["_meta"] = {NS + "auth": {"status": "login_required"}}
    return result


def dispatch(message):
    method, params = message.get("method"), message.get("params") or {}
    if method == "initialize":
        return {"protocolVersion": params["protocolVersion"], "capabilities": {"tools": {}}, "serverInfo": {"name": "erpnext", "version": "0.1.0"}}
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": TOOLS}
    if method == "tools/call":
        name = params.get("name", "")
        try:
            return call(name, params.get("arguments") or {}, params.get("_meta") or {})
        except urllib.error.HTTPError as exc:
            if exc.code >= 500 or exc.code in (408, 429):
                return failure("OUTCOME_UNKNOWN" if name == "todo_create" else "UNREACHABLE")
            return failure("AUTH_REQUIRED" if exc.code == 401 or (exc.code == 403 and name == "connection_connect") else "FORBIDDEN" if exc.code == 403 else "BUSINESS_ERROR")
        except (urllib.error.URLError, OSError, http.client.HTTPException):
            return failure("OUTCOME_UNKNOWN" if name == "todo_create" else "UNREACHABLE")
        except ValueError as exc:
            if name == "todo_create" and str(exc) not in ("INVALID_ADDRESS",):
                return failure("OUTCOME_UNKNOWN")
            return failure(str(exc) if str(exc) in ("AUTH_REQUIRED", "INVALID_ADDRESS") else "BUSINESS_ERROR")
        except (KeyError, TypeError):
            return failure("BUSINESS_ERROR")
    return None


if __name__ == "__main__":
    for line in sys.stdin:
        try:
            message = json.loads(line)
            if "id" not in message:
                continue
            result = dispatch(message)
            reply = {"jsonrpc": "2.0", "id": message["id"]}
            if result is None:
                reply["error"] = {"code": -32601, "message": "Unsupported method"}
            else:
                reply["result"] = result
            print(json.dumps(reply, ensure_ascii=False), flush=True)
        except (ValueError, TypeError, KeyError):
            # Do not log input: it carries per-call credentials.
            continue

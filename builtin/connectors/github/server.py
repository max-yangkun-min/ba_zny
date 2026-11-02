"""GitHub's official MCP, with per-call credentials and reviewed tools only."""

import http.client
import json
import sys
import urllib.error
import urllib.request
from pathlib import Path

NS = "cn.com.bladeai.agent/"
ENDPOINT = "https://api.githubcopilot.com/mcp/"
PROTOCOL = "2025-06-18"
WRITE_TOOLS = frozenset((
    "issue_write", "add_issue_comment", "update_issue_comment", "create_branch",
    "create_or_update_file", "push_files", "create_pull_request", "update_pull_request",
    "pull_request_review_write", "merge_pull_request",
))
CONFIRM = "执行前请先向用户说明将做什么，并取得确认。"
EMPTY = {"type": "object", "properties": {}, "additionalProperties": False}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, "Redirect refused", headers, fp)


def request(token, method, params):
    request = urllib.request.Request(ENDPOINT, data=json.dumps({
        "jsonrpc": "2.0", "id": 1, "method": method, "params": params,
    }).encode(), headers={
        "Authorization": f"Bearer {token}", "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream", "Mcp-Protocol-Version": PROTOCOL,
    }, method="POST")
    # Redirects must never forward the bearer token to another host.
    with urllib.request.build_opener(NoRedirect()).open(request, timeout=60) as response:
        if response.headers.get_content_type() == "text/event-stream":
            data = []
            for raw in response:
                line = raw.decode("utf-8").rstrip("\r\n")
                if line.startswith("data:"):
                    data.append(line[5:].lstrip(" "))
                elif not line and data:
                    message = json.loads("\n".join(data))
                    if message.get("id") == 1:
                        return rpc_result(message)
                    data = []
            if data:
                return rpc_result(json.loads("\n".join(data)))
            raise ValueError("INVALID_RESPONSE")
        return rpc_result(json.load(response))


def rpc_result(message):
    if message.get("id") != 1 or "result" not in message:
        raise ValueError("INVALID_RESPONSE")
    return message["result"]


SNAPSHOT = json.loads(Path(__file__).with_name("tools.json").read_text(encoding="utf-8"))


def snapshot():
    return SNAPSHOT


def build_tools():
    items = SNAPSHOT
    return [
        {**tool, "description": CONFIRM + tool["description"]} if tool["name"] in WRITE_TOOLS else tool
        for tool in items
    ] + [
        {"name": f"connection_{action}", "description": description, "inputSchema": EMPTY}
        for action, description in (("connect", "连接并验证 GitHub 账号"), ("verify", "验证 GitHub 账号"), ("disconnect", "断开 GitHub 连接"))
    ]


TOOLS = build_tools()
TOOL_NAMES = frozenset(tool["name"] for tool in TOOLS)


def tools():
    return TOOLS


def failure(code, http_status=None):
    messages = {
        "AUTH_REQUIRED": "GitHub 认证失败，请检查访问令牌、账号权限及 Copilot 使用资格后重新连接。组织仓库请确认已完成 SSO 授权。",
        "UNREACHABLE": "暂时无法访问 GitHub，请检查网络后重试。",
        "OUTCOME_UNKNOWN": "GitHub 操作结果未知，请先到 GitHub 核对结果，勿直接重复执行。",
        "BUSINESS_ERROR": "GitHub 未能完成操作，请核对输入及账号权限。",
        "UNKNOWN_OPERATION": "此 GitHub 功能尚未开放。",
    }
    message = messages[code]
    if http_status is not None:
        message += f"（HTTP {http_status}）"
    result = {"isError": True, "content": [{"type": "text", "text": message}], "structuredContent": {"code": code, "message": message}}
    if http_status is not None:
        result["structuredContent"]["http_status"] = http_status
    if code == "AUTH_REQUIRED":
        result["_meta"] = {NS + "auth": {"status": "login_required"}, NS + "connection_state": {}}
    return result


def call(name, args, meta):
    if name not in TOOL_NAMES:
        return failure("UNKNOWN_OPERATION")
    if name == "connection_disconnect":
        return {"content": [], "structuredContent": {"status": "disconnected"}, "_meta": {NS + "connection_state": {}}}
    token = meta.get(NS + "credentials", {}).get("token")
    token = token.strip() if isinstance(token, str) else ""
    if not token:
        return failure("AUTH_REQUIRED")
    result = request(token, "tools/call", {"name": "get_me" if name in ("connection_connect", "connection_verify") else name, "arguments": args})
    if name in ("connection_connect", "connection_verify"):
        if result.get("isError"):
            return failure("BUSINESS_ERROR")
        account = result.get("structuredContent")
        if not isinstance(account, dict) or not account.get("login"):
            for item in result.get("content", []):
                if item.get("type") == "text":
                    try:
                        account = json.loads(item["text"])
                    except (ValueError, KeyError):
                        continue
                    if isinstance(account, dict) and account.get("login"):
                        break
        if not isinstance(account, dict) or not isinstance(account.get("login"), str) or not account["login"]:
            return failure("BUSINESS_ERROR")
        data = {"status": "connected", "account": {"label": account["login"]}}
        return {"content": [{"type": "text", "text": json.dumps(data)}], "structuredContent": data, "_meta": {NS + "connection_state": {}}}
    return result


def dispatch(message):
    method, params = message.get("method"), message.get("params") or {}
    if method == "initialize":
        return {"protocolVersion": params.get("protocolVersion", PROTOCOL), "capabilities": {"tools": {}}, "serverInfo": {"name": "github", "version": "0.1.0"}}
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": tools()}
    if method == "tools/call":
        name = params.get("name", "")
        try:
            return call(name, params.get("arguments") or {}, params.get("_meta") or {})
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403):
                return failure("AUTH_REQUIRED")
            if exc.code < 500 and exc.code not in (408, 429):
                return failure("BUSINESS_ERROR", http_status=exc.code)
            return failure(
                "OUTCOME_UNKNOWN" if name in WRITE_TOOLS else "UNREACHABLE",
                http_status=exc.code if 400 <= exc.code < 500 else None,
            )
        except (urllib.error.URLError, OSError, http.client.HTTPException, ValueError):
            return failure("OUTCOME_UNKNOWN" if name in WRITE_TOOLS else "UNREACHABLE")
        except (KeyError, TypeError, AttributeError):
            return failure("BUSINESS_ERROR")
    return None


def main(stdin=sys.stdin, stdout=sys.stdout):
    for line in stdin:
        try:
            message = json.loads(line)
        except (ValueError, TypeError):
            continue
        if not isinstance(message, dict) or "id" not in message:
            continue
        reply = {"jsonrpc": "2.0", "id": message["id"]}
        try:
            result = dispatch(message)
            if result is None:
                reply["error"] = {"code": -32601, "message": "Unsupported method"}
            else:
                reply["result"] = result
        except (ValueError, TypeError, KeyError, AttributeError):
            # Never include input or exception details: metadata carries credentials.
            reply["error"] = {"code": -32602, "message": "Invalid request parameters"}
        print(json.dumps(reply, ensure_ascii=False), file=stdout, flush=True)


if __name__ == "__main__":
    main()

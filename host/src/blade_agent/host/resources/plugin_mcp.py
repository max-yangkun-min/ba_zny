"""Portable plugin MCP configuration, without reading runtime credentials."""

from __future__ import annotations

import ipaddress
import json
import re
from dataclasses import dataclass, field
from importlib import resources
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from jsonschema import Draft202012Validator

from .fetch import read_manifest_bytes
from .limits import LIMITS

AUTH_NAMESPACE = "cn.com.bladeai.agent"
_ENV_NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_HEADER_NAME = re.compile(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+")
_PLACEHOLDER = re.compile(r"\$\{(PLUGIN_ROOT|PLUGIN_DATA)\}")
_MISSING = object()


@dataclass(frozen=True)
class PluginMCPServer:
    name: str
    config: dict[str, Any]
    auth: dict[str, Any] = field(default_factory=dict)


@dataclass
class PluginMCPConfig:
    servers: dict[str, PluginMCPServer] = field(default_factory=dict)
    errors: dict[str, str] = field(default_factory=dict)
    error: str | None = None


def _read_json(package: Path, relative: str) -> Any:
    path = package / relative
    if not path.exists() and not path.is_symlink():
        return _MISSING
    try:
        resolved = path.resolve(strict=True)
        resolved.relative_to(package.resolve(strict=True))
        if not resolved.is_file():
            raise ValueError("配置路径不是普通文件")
    except (OSError, ValueError, RuntimeError) as exc:
        raise ValueError("配置文件路径超出插件或不可访问") from exc
    try:
        payload = read_manifest_bytes(resolved, LIMITS.mcp_manifest_bytes)
    except OSError as exc:
        raise ValueError("配置文件不可读") from exc
    if payload is None:
        raise ValueError("配置文件不可读或超过大小上限")
    try:
        return json.loads(payload)
    except (ValueError, UnicodeError, RecursionError) as exc:
        raise ValueError("配置文件不是合法 JSON") from exc


def _headers(headers: dict[str, str]) -> None:
    seen: set[str] = set()
    for name, value in headers.items():
        if not _HEADER_NAME.fullmatch(name) or name.lower() in seen:
            raise ValueError("HTTP header 名称无效或重复")
        seen.add(name.lower())
        if any(ord(c) < 32 and c != "\t" or ord(c) > 255 or ord(c) == 127 for c in value):
            raise ValueError("HTTP header 值包含无效字符")


def _http(config: dict[str, Any]) -> None:
    if any(c.isspace() or ord(c) < 32 for c in config["url"]):
        raise ValueError("MCP URL 包含无效字符")
    try:
        url = urlsplit(config["url"])
        _ = url.port
        hostname = url.hostname
    except ValueError as exc:
        raise ValueError("MCP URL 无效") from exc
    if url.scheme not in {"http", "https"} or not hostname or url.username is not None or url.password is not None or "#" in config["url"]:
        raise ValueError("MCP URL 必须是无用户信息和片段的 HTTP(S) 地址")
    try:
        loopback = ipaddress.ip_address(hostname).is_loopback
    except ValueError:
        loopback = hostname == "localhost"
    if url.scheme == "http" and not loopback:
        raise ValueError("非本机 MCP 地址必须使用 HTTPS")
    _headers(config.get("headers", {}))


def _package_path(package: Path, value: str) -> None:
    try:
        (package / value).resolve().relative_to(package.resolve())
    except (ValueError, OSError, RuntimeError) as exc:
        raise ValueError("MCP 路径超出插件目录") from exc


def _stdio(package: Path, config: dict[str, Any]) -> None:
    command = config["command"]
    if not command or any(c.isspace() or c == "\x00" for c in command):
        raise ValueError("MCP command 必须是单个可执行文件名")
    if command.startswith("./"):
        _package_path(package, command)
    elif "/" in command or "\\" in command or command in {".", ".."} or "${" in command:
        raise ValueError("MCP command 必须是命令名或 ./ 开头的插件路径")
    env = config.get("env", {})
    if {"PLUGIN_ROOT", "PLUGIN_DATA"} & env.keys():
        raise ValueError("PLUGIN_ROOT 和 PLUGIN_DATA 由运行时提供")
    if any(not name or "=" in name or "\x00" in name for name in env):
        raise ValueError("MCP 环境变量名无效")
    if any("\x00" in value for value in [*config.get("args", []), *env.values()]):
        raise ValueError("MCP 参数或环境变量含空字符")
    cwd = config.get("cwd", "${PLUGIN_ROOT}")
    if cwd.startswith("./"):
        _package_path(package, cwd)
    elif cwd == "${PLUGIN_ROOT}" or cwd.startswith("${PLUGIN_ROOT}/"):
        _package_path(package, "." + cwd[len("${PLUGIN_ROOT}"):])
    elif cwd == "${PLUGIN_DATA}" or cwd.startswith("${PLUGIN_DATA}/"):
        # The actual data directory and symlinks are checked in the runtime.
        suffix = cwd[len("${PLUGIN_DATA}"):].lstrip("/")
        _package_path(Path("/plugin-data"), suffix)
    else:
        raise ValueError("MCP cwd 必须位于插件目录或 PLUGIN_DATA")


def _auth(config: Any, server: dict[str, Any]) -> dict[str, Any]:
    schema = json.loads(resources.files(__package__).joinpath("mcp-auth.schema.json").read_text("utf-8"))
    if not Draft202012Validator(schema["$defs"]["server"]).is_valid(config):
        raise ValueError("MCP 认证扩展无效；只能填写环境变量名")
    if config and server["type"] != "streamable-http":
        raise ValueError("MCP 环境 header 认证只适用于 streamable-http")
    names = [name.lower() for name in server.get("headers", {})]
    references = config.get("env_http_headers", {})
    variables = list(references.values())
    if "bearer_token_env_var" in config:
        variables.append(config["bearer_token_env_var"])
    if any(not _ENV_NAME.fullmatch(name) for name in variables):
        raise ValueError("MCP 认证环境变量名无效")
    _headers({key: "" for key in references})
    if config.get("bearer_token_env_var"):
        names.append("authorization")
    names.extend(key.lower() for key in references)
    if len(names) != len(set(names)):
        raise ValueError("MCP header 存在多个来源")
    return config


def load_plugin_mcp(package: Path) -> PluginMCPConfig:
    """Apply component/server failure boundaries and return non-secret descriptors."""
    result = PluginMCPConfig()
    try:
        data = _read_json(package, "mcp.json")
        if data is _MISSING:
            return result
        schema = json.loads(resources.files(__package__).joinpath("mcp.schema.json").read_text("utf-8"))
        if not isinstance(data, dict) or set(data) - {"$schema", "mcpServers"} or data.get("$schema") != schema["$id"] or not isinstance(data.get("mcpServers"), dict):
            raise ValueError("MCP 配置版本或顶层结构无效")
        extension = _read_json(package, f"{AUTH_NAMESPACE}/mcp-auth.json")
        if extension is not _MISSING and (not isinstance(extension, dict) or set(extension) != {"mcpServers"} or not isinstance(extension["mcpServers"], dict)):
            raise ValueError("MCP 认证扩展顶层结构无效")
        auth_servers = extension["mcpServers"] if extension is not _MISSING else {}
    except ValueError as exc:
        result.error = str(exc)
        return result
    server_schema = {"$ref": "#/$defs/server", "$defs": schema["$defs"]}
    validator = Draft202012Validator(server_schema)
    if len(data["mcpServers"]) > LIMITS.mcp_servers_per_plugin:
        result.error = "MCP server 数量超过上限，仅准备上限内的条目"
    for index, (name, config) in enumerate(data["mcpServers"].items()):
        if index >= LIMITS.mcp_servers_per_plugin:
            break
        try:
            if not validator.is_valid(config):
                raise ValueError("MCP server 不符合官方 schema")
            if config["type"] == "sse":
                raise ValueError("暂不支持 SSE transport")
            if config["type"] == "stdio":
                _stdio(package, config)
            else:
                _http(config)
            auth = _auth(auth_servers.get(name, {}), config)
            result.servers[name] = PluginMCPServer(name, config, auth)
        except ValueError as exc:
            result.errors[name] = str(exc)
    if any(name not in data["mcpServers"] for name in auth_servers):
        result.error = (result.error + "；" if result.error else "") + "认证扩展引用了不存在的 MCP server"
    return result


def expand_plugin_value(value: str, plugin_root: str, plugin_data: str) -> str:
    """Single-pass replacement: replacement text is never expanded again."""
    values = {"PLUGIN_ROOT": plugin_root, "PLUGIN_DATA": plugin_data}
    return _PLACEHOLDER.sub(lambda match: values[match[1]], value)

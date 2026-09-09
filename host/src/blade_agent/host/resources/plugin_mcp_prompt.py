"""Render the discovered plugin MCP snapshot as a secret-free prompt atom.

数据源只允许是会话数据库选择 + 沙盒 MCP snapshot(#2275 / #2273)。本模块是
#2276 的纯文本层:

- 提示词里永远不出现 server ``config``/``auth``/错误正文——URL、headers、env 名、
  bearer token 与协议原文都可能携带秘密或不可信内容,只允许读取
  plugin/server/status/tool id/入口命令这些白名单字段。
- 输出对顺序不敏感:插件、server、工具统一按稳定 key 排序,list 返回顺序变化
  不会产生新的 content revision,自然也不会触发投影器重复注入。
- daemon workspace 映射永远不会出现在这里:daemon-backed session 在更上层被
  ``PluginMCPRuntime`` 拒绝(见 engine 的 resolver 与 ``snapshot`` 门禁),本模块
  只处理已经通过沙盒门禁的 state。

入口命令(state["command"])只对已经 ready 的 server 展示——它由 session
runtime root 生成,是模型在沙盒里调用的真实命令;失败/preparing 的 server 没有
可用的入口,不能把陈旧或未物化的命令写进提示词。
"""

from __future__ import annotations

import re
from collections.abc import Collection, Mapping, Sequence
from typing import Any

from .mcp_visibility import tool_visible_to

# Tool/server/plugin 名称里的控制字符会破坏行式 diff 语义,统一折叠掉。
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")
_MAX_TOKEN = 200
# 每个 server 展示的工具 id 数量上限:清单只做索引,细节留给按需 help。
_MAX_TOOL_IDS = 50

_HEADER = (
    "本会话已启用插件的 MCP 工具清单（沙盒自动发现，只做索引；"
    "调用使用入口 --call 原工具名；参数等细节用入口 --list 获取。"
    "每次调用直接执行完整入口 --call 原工具名，不追加 head、管道、重定向或其它命令；"
    "平台需要完整输出绑定工具来源，截断会导致界面卡片无法显示。"
    "带 ui.resourceUri 的工具成功后平台自动展示可交互卡片，数据选择由用户在卡片中完成）:"
)


def _token(value: Any) -> str | None:
    """Sanitize one free string into a single-line prompt token."""
    if not isinstance(value, str):
        return None
    text = _CTRL_RE.sub(" ", value).strip()
    if not text:
        return None
    return text[:_MAX_TOKEN]


def _tool_entry(tool: Mapping[str, Any]) -> str | None:
    """工具身份 = 调用的原 toolName;没有 toolName 时退回 CLI alias name。"""
    primary = _token(tool.get("toolName"))
    alias = _token(tool.get("name"))
    if primary is None:
        if alias is None:
            return None
        return alias
    if alias is None or alias == primary:
        return primary
    return f"{primary}({alias})"


def _tool_ids(tools: Any) -> list[str]:
    if not isinstance(tools, list):
        return []
    seen: set[str] = set()
    result: list[str] = []
    for tool in tools:
        if not isinstance(tool, dict):
            continue
        if not tool_visible_to(tool, "model"):
            continue
        entry = _tool_entry(tool)
        if entry is None or entry in seen:
            continue
        seen.add(entry)
        result.append(entry)
    return sorted(result)


def _line_for_state(state: Mapping[str, Any]) -> str | None:
    """Render one per-server/per-plugin snapshot state line."""
    plugin = _token(state.get("plugin"))
    server = _token(state.get("server"))
    status = str(state.get("status") or "")
    if status == "ready":
        ids = _tool_ids(state.get("tools"))
        entry = _token(state.get("command"))
        if plugin is None or entry is None:
            return None
        if server is not None:
            base = f"* 插件「{plugin}」/服务「{server}」: 可用"
        else:
            base = f"* 插件「{plugin}」: 可用"
        if not ids:
            return f"{base};入口: {entry};暂无已发现工具"
        shown = ids[:_MAX_TOOL_IDS]
        # 截断必须显式标记:否则模型会把部分清单当成完整全集。
        truncated = (
            f"（仅展示前 {_MAX_TOOL_IDS} 个,完整清单用入口 --list 获取）"
            if len(ids) > _MAX_TOOL_IDS
            else ""
        )
        return f"{base};入口: {entry};工具: {'、'.join(shown)}{truncated}"
    if status == "preparing":
        if plugin is None:
            return None
        if server is not None:
            return f"* 插件「{plugin}」/服务「{server}」: 正在准备工具清单,完成后再使用"
        return f"* 插件「{plugin}」: 正在准备工具清单,完成后再使用"
    # error 及其它失败终态:只给稳定的非秘密错误分类,正文永不上屏。
    error_code = _token(state.get("error_code"))
    if plugin is None:
        return None
    reason = f"（错误分类 {error_code}）" if error_code is not None else ""
    if server is not None:
        return f"* 插件「{plugin}」/服务「{server}」: 暂不可用{reason};选择已保留,可重试"
    return f"* 插件「{plugin}」: 暂不可用{reason};选择已保留,可重试"


def render_plugin_mcp_capabilities_prompt(
    states: Sequence[Mapping[str, Any]],
    *,
    selected: Collection[str],
) -> str | None:
    """Build the secret-free capability index for the current session selection.

    ``states`` 是 ``PluginMCPRuntime.snapshot`` 返回的持久化 state;
    ``selected`` 是会话数据库里的插件选择。选择是唯一的数据源:已准备但已取消的
    插件(取消不删文件)不会出现在输出里;没有任何选中插件或没有任何对应 state
    时返回 ``None``(投影器按 Absent 处理,不发消息)。
    """
    selected_set = set(selected)
    if not selected_set:
        return None
    lines: list[str] = []
    for plugin in sorted(selected_set):
        if _token(plugin) is None:
            continue
        plugin_states = [
            state
            for state in states
            if isinstance(state, Mapping) and state.get("plugin") == plugin
        ]
        for state in sorted(
            plugin_states,
            key=lambda item: (
                item.get("server") is None,
                str(item.get("server") or ""),
            ),
        ):
            line = _line_for_state(state)
            if line is not None:
                lines.append(line)
    if not lines:
        return None
    return "\n".join([_HEADER, *lines])

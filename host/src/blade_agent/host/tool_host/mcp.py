"""框架级 MCP ToolProvider（Streamable HTTP 等），对接任意兼容 MCP 的服务端。"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from langchain_mcp_adapters.client import MultiServerMCPClient

from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec

from ..skills.frontmatter import parse_frontmatter
from ..skills.loader import langchain_tool_parameters_schema
from ..skills.registry import SkillMeta, SkillRegistry

from .registry import ToolConflictError, ToolRegistry

logger = logging.getLogger(__name__)

# ToolRegistry 中 provider 段不得含冒号；与现有 Bash/File 等并列
_PROVIDER_NAME_RE = re.compile(r"^[a-z][a-z0-9_]{0,62}$")

_FM_BOUNDARY_RE = re.compile(r"^---\s*\n(.*?)\n---\s*\n", re.DOTALL)

_SCENARIO_CONFIG_REL = Path(".agent") / "scenario" / "config.json"

_MCP_CONNECT_TIMEOUT_S = 8.0


def _noop_tool_context(_ctx: ToolCallContext) -> None:
    """占位：满足 ToolProvider 的 context 形参约定；MCP 执行链当前不读会话字段（预留审计/配额等）。"""


@dataclass(frozen=True, slots=True)
class SkillMcpBinding:
    """从 SKILL.md frontmatter 解析出的 MCP 接线（对齐 MA ``root.yaml`` 里 ``tools[].mcp`` 语义）。"""

    provider_name: str
    url: str
    transport: str


def _default_mcp_provider_from_skill_id(skill_id: str) -> str:
    """由 skill_id 生成默认 provider 名，保证多 Skill 多 MCP 时工具前缀不冲突。"""
    s = skill_id.strip().lower().replace("/", "_").replace("-", "_")
    s = re.sub(r"[^a-z0-9_]", "_", s)
    s = re.sub(r"_+", "_", s).strip("_")
    if not s:
        s = "skill_mcp"
    if not _PROVIDER_NAME_RE.match(s):
        s = "skill_mcp"
    return s[:63]


def _parse_skill_mcp_binding_dict(
    skill_md_path: Path,
    *,
    skill_id: str,
    raw: dict[str, Any],
) -> SkillMcpBinding | None:
    url_val = raw.get("url")
    if not isinstance(url_val, str) or not url_val.strip():
        logger.warning("SKILL.md mcp.url 无效或缺失：%s", skill_md_path)
        return None

    transport_raw = raw.get("transport")
    transport = (
        str(transport_raw).strip()
        if isinstance(transport_raw, str)
        else "streamable_http"
    )
    transport = transport or "streamable_http"

    prov_raw = raw.get("provider")
    if isinstance(prov_raw, str) and prov_raw.strip():
        provider_name = prov_raw.strip().lower()
    else:
        provider_name = _default_mcp_provider_from_skill_id(skill_id)

    if not _PROVIDER_NAME_RE.match(provider_name):
        logger.warning(
            "SKILL.md mcp.provider 非法（须匹配 %s）：%s —— 使用 skill_id 推导名",
            _PROVIDER_NAME_RE.pattern,
            skill_md_path,
        )
        provider_name = _default_mcp_provider_from_skill_id(skill_id)

    return SkillMcpBinding(provider_name=provider_name, url=url_val.strip(), transport=transport)


def parse_skill_mcp_bindings(skill_md_path: Path, *, skill_id: str) -> list[SkillMcpBinding]:
    """解析 ``SKILL.md`` 中可选的 ``mcp:`` 声明，返回 0..N 个 bindings。

    **仅同步读本地文件**，不设网络连接；网络连接由 ``await connect_mcp_tool_provider(...)`` 完成。

    frontmatter 示例（多 MCP）::

        mcp:
          - url: http://127.0.0.1:8009/mcp/
            provider: gis_mcp
          - url: http://127.0.0.1:8010/mcp/
            provider: geo_mcp

    ``transport`` 可省略，默认为 ``streamable_http``。
    """
    try:
        text = skill_md_path.read_text(encoding="utf-8")
    except OSError:
        return []
    match = _FM_BOUNDARY_RE.match(text)
    if not match:
        return []
    fm = parse_frontmatter(match.group(1))
    raw = fm.get("mcp")
    if raw is None:
        return []

    bindings: list[SkillMcpBinding] = []
    seen_providers: set[str] = set()

    def _push(binding: SkillMcpBinding | None) -> None:
        if binding is None:
            return
        if binding.provider_name in seen_providers:
            logger.warning(
                "SKILL.md mcp.provider 重复（将忽略后续项）provider=%s path=%s",
                binding.provider_name,
                skill_md_path,
            )
            return
        seen_providers.add(binding.provider_name)
        bindings.append(binding)

    if isinstance(raw, list):
        for item in raw:
            if not isinstance(item, dict):
                logger.warning("SKILL.md mcp 列表项必须是映射表：%s", skill_md_path)
                continue
            _push(_parse_skill_mcp_binding_dict(skill_md_path, skill_id=skill_id, raw=item))
        return bindings

    logger.warning("SKILL.md mcp 声明必须是列表（每项是映射表）：%s", skill_md_path)
    return []


def _explicit_mcp_skill_ids(
    primary_skill_id: str | None,
    bound_skill_id: str | None,
    extra_skill_ids: Sequence[str] | None,
    scenario_skill_ids: Sequence[str] | None = None,
) -> frozenset[str]:
    """本会话显式相关的 skill id（主技能 / 绑定 / 历史推断），用于裁剪会话目录快照。

    ``Engine.create_session`` 会把技能源中的技能**批量同步**到 ``.agents/skills``；
    若不加过滤，会把磁盘上所有快照都当成 MCP 候选，从而抵消按会话收紧 MCP 的目的。
    """
    out: set[str] = set()
    for raw in (
        primary_skill_id,
        bound_skill_id,
        *(extra_skill_ids or ()),
        *(scenario_skill_ids or ()),
    ):
        if not raw:
            continue
        sid = str(raw).strip()
        if sid:
            out.add(sid)
    return frozenset(out)


def _scenario_skill_ids(session_workspace: Path | None) -> tuple[str, ...]:
    """从会话的 scenario config 读取 skills 列表（用于 MCP 候选集合构建）。

    该配置由 Web 场景启动流程写入：``.agent/scenario/config.json``。
    """
    if session_workspace is None:
        return ()
    config_path = (Path(session_workspace) / _SCENARIO_CONFIG_REL).resolve()
    if not config_path.exists():
        return ()
    try:
        payload = json.loads(config_path.read_text(encoding="utf-8"))
    except Exception as exc:
        logger.warning("Failed to load scenario config '%s': %s", config_path, exc)
        return ()
    raw = payload.get("skills") if isinstance(payload, dict) else None
    if not isinstance(raw, list):
        return ()
    seen: set[str] = set()
    out: list[str] = []
    for item in raw:
        if not isinstance(item, str):
            continue
        sid = item.strip()
        if not sid or sid in seen:
            continue
        seen.add(sid)
        out.append(sid)
    return tuple(out)


def collect_session_skill_metas_for_mcp(
    *,
    skill_registry: SkillRegistry,
    primary_skill_id: str | None,
    bound_skill_id: str | None,
    extra_skill_ids: Sequence[str] | None = None,
    session_workspace: Path | None = None,
) -> tuple[list[SkillMeta], list[SkillMeta]]:
    """与 ``ensure_mcp_providers_for_session_skills`` 相同的候选 skill 队列（同步、无网络）。

    会话目录 ``.agents/skills`` 中的快照**仅在与显式 skill 集合相交时**并入队列（见
    ``_explicit_mcp_skill_ids``），避免「未绑定任何技能的新会话」因全量同步而暴露全部 MCP。
    """
    scenario_ids = _scenario_skill_ids(session_workspace)
    explicit_ids = _explicit_mcp_skill_ids(
        primary_skill_id,
        bound_skill_id,
        extra_skill_ids,
        scenario_skill_ids=scenario_ids,
    )
    seen_ids: set[str] = set()
    metas_queue: list[SkillMeta] = []

    def _push_meta(meta: SkillMeta) -> None:
        sid = (meta.skill_id or "").strip()
        if not sid or sid in seen_ids:
            return
        seen_ids.add(sid)
        metas_queue.append(meta)

    for raw in (
        primary_skill_id,
        bound_skill_id,
        *scenario_ids,
        *(extra_skill_ids or ()),
    ):
        if not raw or not str(raw).strip():
            continue
        sid = str(raw).strip()
        try:
            _push_meta(skill_registry.get(sid))
        except KeyError:
            pass

    session_snapshots_merged: list[SkillMeta] = []
    if session_workspace is not None and explicit_ids:
        for snap in skill_registry.get_session_skills(session_workspace):
            sid = (snap.skill_id or "").strip()
            if sid and sid in explicit_ids:
                session_snapshots_merged.append(snap)
                _push_meta(snap)

    return metas_queue, session_snapshots_merged


def discover_mcp_provider_names_for_session_skills(
    *,
    skill_registry: SkillRegistry,
    primary_skill_id: str | None,
    bound_skill_id: str | None,
    extra_skill_ids: Sequence[str] | None = None,
    session_workspace: Path | None = None,
) -> frozenset[str]:
    """本会话候选 Skill 在 ``SKILL.md`` 中声明的 MCP ``provider`` 名（与是否已连接无关）。

    用于在构建 LLM ``tool_specs`` 前收紧可见工具；全局 ``ToolRegistry`` 仍可缓存已连上的 MCP。
    """
    if not mcp_enabled_from_environ():
        return frozenset()
    metas_queue, _ = collect_session_skill_metas_for_mcp(
        skill_registry=skill_registry,
        primary_skill_id=primary_skill_id,
        bound_skill_id=bound_skill_id,
        extra_skill_ids=extra_skill_ids,
        session_workspace=session_workspace,
    )
    names: set[str] = set()
    for meta in metas_queue:
        for binding in parse_skill_mcp_bindings(Path(meta.md_path), skill_id=meta.skill_id):
            names.add(binding.provider_name)
    return frozenset(names)


def narrow_mode_registry_to_session_mcp(
    mode_registry: ToolRegistry,
    *,
    global_registry: ToolRegistry,
    allowed_mcp_providers: frozenset[str],
) -> ToolRegistry:
    """从模式注册表中去掉「非本会话候选 Skill」所声明的 MCP 命名空间（不修改全局注册表）。"""
    mcp_provider_names = getattr(global_registry, "mcp_provider_names", None)
    if not callable(mcp_provider_names):
        return mode_registry
    mcp_names = mcp_provider_names()
    if not mcp_names:
        return mode_registry
    base_names = frozenset(mode_registry.provider_names())
    keep = (base_names - mcp_names) | (base_names & allowed_mcp_providers)
    if keep == base_names:
        return mode_registry
    return mode_registry.subset(include_providers=set(keep))


async def ensure_mcp_providers_for_session_skills(
    *,
    skill_registry: SkillRegistry,
    tool_registry: ToolRegistry,
    primary_skill_id: str | None,
    bound_skill_id: str | None,
    extra_skill_ids: Sequence[str] | None = None,
    session_workspace: Path | None = None,
) -> None:
    """按会话实际涉及的 Skill **按需**连接并注册 MCP，避免 Engine 启动即拉满全部技能源上的 MCP 工具。

    **须在已有 asyncio 事件循环内 await**（与 ``ChatOrchestrator._run_chat``、TUI worker loop 一致），
    在此循环上直接 ``await`` MCP 的 ``get_tools``，避免嵌套 ``asyncio.run`` / 额外线程导致连接失败。

    触发条件（去重）：``primary_skill_id``、``bound_skill_id``、``extra_skill_ids``（历史推断）、
    以及 ``session_workspace`` 下 ``.agents/skills`` 已同步的技能副本。
    已注册的 ``provider`` 会跳过；仅 ``SKILL.md`` 含有效 ``mcp`` 块的 Skill 会发起连接。
    """
    if not mcp_enabled_from_environ():
        return

    metas_queue, _ = collect_session_skill_metas_for_mcp(
        skill_registry=skill_registry,
        primary_skill_id=primary_skill_id,
        bound_skill_id=bound_skill_id,
        extra_skill_ids=extra_skill_ids,
        session_workspace=session_workspace,
    )

    if not metas_queue:
        return

    registered = set(tool_registry.provider_names())
    for meta in metas_queue:
        for binding in parse_skill_mcp_bindings(Path(meta.md_path), skill_id=meta.skill_id):
            if binding.provider_name in registered:
                continue
            prov = await connect_mcp_tool_provider(
                mcp_url=binding.url,
                provider_name=binding.provider_name,
                mcp_server_key="default",
                transport=binding.transport,
                connect_timeout_s=_MCP_CONNECT_TIMEOUT_S,
            )
            if prov is None:
                continue
            try:
                tool_registry.register(prov)
            except ToolConflictError:
                continue
            else:
                registered.add(binding.provider_name)


def _normalize_mcp_url(url: str) -> str:
    u = url.strip()
    return u if u.endswith("/") else f"{u}/"


_MCP_ENV_OFF = frozenset({"false", "0", "no", "off"})


def mcp_enabled_from_environ() -> bool:
    """是否允许宿主按 Skill 声明连接 MCP 并注册工具（不启动 MCP 服务端）。

    ``BLADE_AGENT_MCP_ENABLED``：推荐 ``true`` / ``false``；未设置默认为开启。
    关闭还可写 ``0`` / ``no`` / ``off``；开启还可写 ``1`` / ``yes`` / ``on``（大小写不敏感）。
    """
    raw = os.environ.get("BLADE_AGENT_MCP_ENABLED")
    if raw is None:
        return True
    v = raw.strip().lower()
    if not v:
        return True
    if v in _MCP_ENV_OFF:
        return False
    return True


async def connect_mcp_tool_provider(
    *,
    mcp_url: str,
    provider_name: str = "mcp",
    mcp_server_key: str = "default",
    transport: str = "streamable_http",
    connect_timeout_s: float = 90.0,
) -> McpToolProvider | None:
    """在**当前运行中的事件循环**上连接 MCP 并构造 ``McpToolProvider``。

    失败（超时、网络、协议错误等）时返回 ``None``（必要时写 warning）；不在此函数内使用 ``asyncio.run`` 或额外线程，
    以便与 uvicorn / ``ChatOrchestrator.chat`` / TUI worker 共用同一循环，行为与 multi-agent 侧 ``await get_tools`` 一致。
    """
    url = _normalize_mcp_url(mcp_url)
    try:
        mcp_client, lc_tools = await asyncio.wait_for(
            _connect_and_list_tools(url, mcp_server_key, transport),
            timeout=connect_timeout_s,
        )
    except Exception as exc:
        logger.warning(
            "MCP 连接失败 provider=%s url=%s transport=%s err=%s",
            provider_name,
            url,
            transport,
            exc,
            exc_info=logger.isEnabledFor(logging.DEBUG),
        )
        return None
    prov = McpToolProvider._from_client_and_tools(
        provider_name=provider_name,
        mcp_client=mcp_client,
        lc_tools=lc_tools or [],
    )
    specs = prov.list_tools()
    if not specs:
        logger.warning("MCP 未返回任何工具 provider=%s url=%s", provider_name, url)
        return None
    return prov


class McpToolProvider:
    """连接一个 MCP HTTP 端点，将远端工具映射为宿主 ``ToolSpec``。

    ``MultiServerMCPClient`` 的 **服务键**（``mcp_server_key``）只在客户端配置里区分多服务；
    **ToolRegistry 命名空间**由 ``provider_name`` 决定，形如 ``{provider_name}:<远端工具名>``。

    实例均通过 ``await connect_mcp_tool_provider(...)`` 构造，以保证在正确的事件循环上完成握手。
    """

    _blade_agent_mcp_source = True
    __slots__ = ("name", "_mcp_client", "_lc_tools", "_specs")

    def __init__(
        self,
        *,
        provider_name: str,
        mcp_client: Any,
        lc_tools: Sequence[Any],
    ) -> None:
        self.name = provider_name
        self._mcp_client = mcp_client
        self._lc_tools: dict[str, Any] = {}
        self._specs: list[ToolSpec] = []
        self._ingest_langchain_tools(lc_tools)

    @classmethod
    def _from_client_and_tools(
        cls,
        *,
        provider_name: str,
        mcp_client: Any,
        lc_tools: Sequence[Any],
    ) -> McpToolProvider:
        return cls(
            provider_name=provider_name,
            mcp_client=mcp_client,
            lc_tools=lc_tools,
        )

    def _ingest_langchain_tools(self, lc_tools: Sequence[Any]) -> None:
        for t in lc_tools:
            tname = getattr(t, "name", "") or ""
            if not tname:
                continue
            self._lc_tools[tname] = t
            desc = (getattr(t, "description", None) or "").strip()[:800]
            if not desc:
                desc = f"MCP 工具：{tname}"
            meta = getattr(t, "metadata", None) or {}
            disp = str(meta.get("display_name") or "").strip() or f"MCP · {tname}"
            self._specs.append(
                ToolSpec(
                    name=tname,
                    display_name=disp,
                    description=desc,
                    parameters=langchain_tool_parameters_schema(t),
                ),
            )

    def list_tools(self) -> list[ToolSpec]:
        return list(self._specs)

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        _noop_tool_context(context)
        lc = self._lc_tools.get(tool_name)
        if lc is None:
            return ToolResult(
                output=json.dumps({"error": f"未知 MCP 工具: {tool_name}"}, ensure_ascii=False),
                is_error=True,
            )
        try:
            if hasattr(lc, "ainvoke"):
                out = await lc.ainvoke(arguments)
            else:
                out = lc.invoke(arguments)
        except Exception as exc:
            return ToolResult(
                output=json.dumps({"error": str(exc), "tool": tool_name}, ensure_ascii=False),
                is_error=True,
            )
        return _tool_result_from_output(out)


async def _connect_and_list_tools(
    url: str,
    mcp_server_key: str,
    transport: str,
) -> tuple[Any, list[Any]]:
    desc = {mcp_server_key: {"url": url, "transport": transport}}
    client = MultiServerMCPClient(desc)
    tools = await client.get_tools()
    tool_list = list(tools or [])
    return client, tool_list


def _tool_result_from_output(out: Any) -> ToolResult:
    # langchain_mcp_adapters 0.2.x: ainvoke() 在 tool_call_id=None 时返回 content block 列表
    # 形如 [{"type": "text", "text": "..."}, ...]，需提取并合并 text 字段，而非把列表整体序列化
    if isinstance(out, list) and out and isinstance(out[0], dict) and "type" in out[0]:
        texts: list[str] = []
        for block in out:
            if isinstance(block, dict) and block.get("type") == "text":
                t = block.get("text", "")
                if isinstance(t, str):
                    texts.append(t)
        if texts:
            merged = "\n".join(texts)
            try:
                payload: Any = json.loads(merged)
            except json.JSONDecodeError:
                payload = {"result": merged}
            return ToolResult(
                output=json.dumps(payload, ensure_ascii=False, default=str),
                is_error=False,
            )
    if isinstance(out, (dict, list)):
        payload = out
    elif isinstance(out, str):
        try:
            payload = json.loads(out)
        except json.JSONDecodeError:
            payload = {"result": out}
    else:
        payload = {"result": out}
    return ToolResult(
        output=json.dumps(payload, ensure_ascii=False, default=str),
        is_error=False,
    )

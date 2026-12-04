"""Narrow server inputs for the lite chat runtime.

The lite runtime assembles its own run spec, so it needs far less from the
server than :mod:`internal_runner` provides. These endpoints exist because the
answers it cannot compute itself live here:

* which model a user may use, including credential resolution and catalog
  probing;
* what context a run should carry, including memory recall and knowledge
  retrieval, which must go through ``ContextProjector`` so incremental
  expression and de-duplication keep working.

Both endpoints are deliberately narrow. They do the one read the caller asked
for and return, without resolving a sandbox, syncing plugin registries or
touching workspace files. Reusing ``prepare_run`` here would put every lite
request back on the seven-phase path the runtime exists to avoid.

The server keeps no per-session state for this runtime; the caller caches the
profile response on its own side.
"""

from __future__ import annotations

import asyncio
import logging
import os
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from blade_agent.server import deps, service_auth

from .internal_runner import (
    RunLookup,
    _assemble_context,
    _run_spec_and_prompt,
    _serialize_atom,
)

router = APIRouter(prefix="/internal/lite", include_in_schema=False)
log = logging.getLogger(__name__)


# Sources the lite runtime has no environment for. Clearing the fetcher is the
# whole difference from the sandbox runtime: the projection, ordering and diff
# behaviour stay identical, and a loader answers Absent for a missing fetcher,
# which is the same answer it already gives when a host does not wire one.
# The tool policy a lite session runs with, named here rather than only read from
# the session record so the prompt and the tool list are derived from one value.
# Both spellings of the shell tools appear because the registry keys a tool as
# "provider:name" while the prompt builder compares bare names.
_LITE_DISABLE_TOOLS = (
    "Bash", "bash:Bash",
    "BgBash", "bash:BgBash",
    "code:run",
    "fork:Agent",
    # Skills are not read here. A skill's value is mostly in the tools it brings,
    # and running those needs an execution environment a lite session does not
    # have; the capability this runtime does offer arrives as a platform or MCP
    # tool instead.
    "ReadSkill", "skill:ReadSkill",
    # Skill-backed flows would run the same scripts.
    "workflow__run", "workflow:run",
)

_LITE_DROPPED_SERVICES = frozenset(
    {
        "workspace_tree",
        "sandbox_agents_md",
        "group_instruction",
        "group_workspace",
        "topic_assets",
        "topic_asset_references",
        "browser_capability",
        "connected_computers",
        "connected_phones",
    }
)


class ProfileLookup(BaseModel):
    """One model resolution request."""

    user_id: str = Field(min_length=1)
    model: str | None = None


@router.post("/profile")
async def resolve_profile(
    lookup: ProfileLookup,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, Any]:
    """Resolve the model profile for one user.

    This cannot move to the runner: the platform path probes the model catalog
    and resolves a per-user credential, and a second implementation of either
    would drift from this one. It is still cheap, because it is a single
    resolution rather than an assembly chain.
    """
    from blade_agent.server.model_request import resolve_user_model_profile

    profile = await asyncio.to_thread(
        resolve_user_model_profile, engine, lookup.model, lookup.user_id
    )
    # The field names come from LLMProfile, not from a guess: it exposes
    # api_base rather than base_url, and backend rather than provider. Reporting
    # a name the profile does not have raises at response time, which turns a
    # working resolution into a 500.
    return {
        "backend": profile.backend,
        "model": profile.model,
        "config_id": profile.config_id,
        "base_url": profile.api_base,
        "api_key": profile.api_key,
        "extra_headers": dict(profile.extra_headers or {}),
        "extra_body": dict(profile.extra_body or {}),
        "model_auth_mode": profile.model_auth_mode,
    }


class ContextLookup(BaseModel):
    """One context assembly request."""

    session_id: str = Field(min_length=1)
    user_id: str = Field(min_length=1)
    environment_keys: list[str] | None = None
    branch_tip: str | None = None
    start_reason: str = "message"
    root_memory_in_go: bool = False


@router.post("/context")
async def assemble_context(
    lookup: ContextLookup,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, Any]:
    """Return the system prompt, tools and context atoms for one run.

    The projection is shared with the sandbox runtime; only the service bag is
    trimmed. Memory recall and knowledge retrieval therefore keep their existing
    semantics instead of growing a second implementation, and the diff behaviour
    that keeps the system prompt stable within a run is unchanged.
    """
    run_lookup = RunLookup(
        session_id=lookup.session_id,
        user_id=lookup.user_id,
        environment_keys=lookup.environment_keys,
    )
    from blade_agent.host.sessions import SessionIndex  # noqa: F401 - type only

    # 512 个会话同时跑的时候，这个接口在实测里平均 12.7 秒、最长 39 秒，而它
    # 的兄弟接口 /api/config 只要 42ms。分段计时是为了在不猜的前提下指出那 12
    # 秒落在哪一段：session 记录、run input、prompt 构建、model profile，还是
    # context 装配。只记耗时不记内容，压测时开 BLADE_LITE_CONTEXT_TIMING=1。
    import time as _time
    _timing = bool(os.environ.get("BLADE_LITE_CONTEXT_TIMING"))
    _t0 = _time.perf_counter()
    _spec_marks: list[tuple[str, float]] = []
    _stages: list[tuple[str, float]] = []

    def _mark(name: str, at: float | None = None) -> None:
        _stages.append((name, at if at is not None else _time.perf_counter()))

    spec, prompt = await asyncio.to_thread(
        _run_spec_and_prompt, engine, run_lookup,
        disable_tools_override=_LITE_DISABLE_TOOLS,
        timing=_spec_marks,
    )
    # 把 _run_spec_and_prompt 内部的分段并进来，保持一个时间轴。
    if _timing:
        for name, at in _spec_marks:
            _stages.append((name, at))
    _mark("spec_and_prompt")
    memory_state: dict[str, Any] = {}
    assembly, _ = await _assemble_context(
        engine,
        run_lookup,
        prompt,
        spec["message"],
        "root",
        lookup.branch_tip or spec["branch_tip"],
        lookup.start_reason,
        registry_token=None,
        memory_state=memory_state,
        root_memory_in_go=lookup.root_memory_in_go,
        drop_services=_LITE_DROPPED_SERVICES,
    )
    atoms = [_serialize_atom(item) for item in assembly.contexts]
    _mark("assemble_context")
    injected = memory_state.get("injection_result", {}).get("injected", [])
    hit_ids = sorted(
        {int(item["id"]) for item in injected if str(item.get("id", "")).isdigit() and int(item["id"]) > 0}
    )
    for atom in atoms:
        if atom["name"] == "memory" and atom["status"] == "present":
            atom["memory_hit_ids"] = hit_ids
    # A lite session has no shell, so a prompt that still describes Bash would
    # make the model call a tool that is not registered, and each attempt costs a
    # round trip. Catching it here names the cause instead of leaving a run that
    # reports "tool not registered" with no explanation.
    system_prompt = spec.get("system_prompt", "")
    # Only a tool description counts. Naming a tool in prose ("prefer Read over
    # Bash") is advice, and catching it here would fail runs for wording rather
    # than for a tool the model can actually call.
    described = {
        line.split("`")[1]
        for line in system_prompt.split(chr(10))
        if line.strip().startswith("- `") and line.count("`") >= 2
    }
    leaked = [name for name in _LITE_BLOCKED_PROMPT_TOOLS if name in described]
    if leaked:
        raise HTTPException(
            500,
            f"lite system prompt describes unavailable tools: {', '.join(leaked)}",
        )
    tools, names = _lite_tools(spec)
    _mark("serialize")
    if _timing:
        # 报的是每段自己的耗时（与上一段的差），不是累计时刻——上一版报成
        # 累计值，让 assemble_context 看起来和 total 一样大，实际它只花了 11ms。
        ordered = sorted(_stages, key=lambda item: item[1])
        parts = []
        prev = _t0
        for name, at in ordered:
            parts.append(f"{name}={(at - prev) * 1000.0:.0f}ms")
            prev = at
        total_ms = (_time.perf_counter() - _t0) * 1000.0
        parts.append(f"tail={(total_ms - (prev - _t0) * 1000.0):.0f}ms")
        log.info(
            "lite context timing session=%s user=%s total=%.0fms %s",
            lookup.session_id,
            lookup.user_id,
            total_ms,
            " ".join(parts),
        )
    result: dict[str, Any] = {
        "atoms": atoms,
        "contexts_frozen": getattr(assembly, "contexts_frozen", False),
        "system_prompt": spec.get("system_prompt", ""),
        "tools": tools,
        "tool_names": names,
        # The provider snapshot is produced here because it freezes the dialect,
        # reasoning policy and multimodal decision, all of which come from the
        # model profile. Rebuilding it in Go would be a second implementation of
        # provider policy.
        "provider": spec.get("provider"),
        "disable_tools": list(spec.get("disable_tools", ()) or ()),
    }
    if "recall_input" in memory_state:
        result["memory_recall_input"] = memory_state["recall_input"]
    return result


# Tools a lite prompt must not describe, because a lite session cannot run them.
_LITE_BLOCKED_PROMPT_TOOLS = ("Bash", "BgBash")

# Tools that need a shell, a browser or a subagent. They are removed here rather
# than kept and made to fail: a tool the model can see but cannot use is an
# invitation to try it, and the refusal costs a round trip every time.
# Blocked by the trailing segment of a resolved name. A registry tool resolves
# to "source:Name" and the runner matches on the part after the colon, so
# comparing whole strings would keep "bash:Bash" merely because it is not
# spelled "Bash".
_LITE_BLOCKED_TOOLS = frozenset(
    {
        "Bash",
        "BgBash",
        "CodeRun",
        "ReadSkill",
        # Subagents can spawn a sandbox session, which a lite run cannot own.
        "Agent",
    }
)

# Blocked by exact name. These are runner-side tool names that carry no source
# prefix, and their trailing segment is too generic to match safely: "code:run"
# ends in "run", which would also block an unrelated tool called "run".
_LITE_BLOCKED_EXACT = frozenset({"code:run", "code_run"})


def _is_blocked_lite_tool(name: str) -> bool:
    """Report whether a tool name or a resolved ``source:Name`` is blocked.

    Matching the trailing segment keeps one list covering both spellings, and
    makes an unknown source cannot smuggle a blocked tool through.
    """
    if not name:
        return False
    if name in _LITE_BLOCKED_EXACT:
        return True
    _, _, tail = name.partition(":")
    return (tail or name) in _LITE_BLOCKED_TOOLS


def _lite_tools(spec: dict[str, Any]) -> tuple[list[dict[str, Any]], dict[str, str]]:
    """Return the tool schemas a lite run may use."""
    schemas = spec.get("tools") or []
    names = spec.get("tool_names") or {}
    kept: list[dict[str, Any]] = []
    for item in schemas:
        declared = item.get("function", {}).get("name", "")
        resolved = names.get(declared, declared)
        if _is_blocked_lite_tool(declared) or _is_blocked_lite_tool(resolved):
            continue
        kept.append(item)
    kept_names = {
        item["function"]["name"]: names.get(item["function"]["name"], item["function"]["name"])
        for item in kept
    }
    return kept, kept_names

"""Server-owned inputs for the Go runner; no existing chat entry calls these routes."""

from __future__ import annotations

import asyncio
import errno
import hashlib
import json
import logging
import inspect
import sys
import threading
import time
from collections.abc import Sequence
from contextlib import ExitStack, contextmanager
from dataclasses import asdict, replace
from pathlib import Path
import tempfile
from time import perf_counter
from typing import TYPE_CHECKING, Any, Literal, cast

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from blade_agent.host.runner_reads import runner_read, runner_read_scope, without_runner_reads
from blade_agent.host.run_credentials import scoped_run_registry_token
from blade_agent.host._async_io import run_sync_cancellation_safe
from blade_agent.host.checkpoints import SKILL_EDITOR_SOLUTION_ID, is_file_checkpoints_enabled
from blade_agent.host.sessions.history_writes import capture_pending_history_records
from blade_agent.host.sessions.history import DETACHED_ANNOTATION_KINDS, JsonlHistoryStore
from blade_agent.host.sessions.prepare_history import HistoryChangedDuringPreparationError, PrepareHistoryStore, ProjectedSpec
from blade_agent.host.orchestrator.tool_registry_setup import USER_HIDDEN_TODO_TOOL, build_mode_tool_registry
from blade_agent.host.orchestrator.prompt import subagent_responsibility
from ._runner_subagents import SUBAGENT_BLOCKED_TOOLS, SUBAGENT_TOOLS, SpawnIntent, prepare_subagent, subagent_tool_specs
from blade_agent.host.orchestrator.headless_setup import build_headless_tool_filter, inject_submit_result_tool
from blade_agent.host.tool_host.headless import build_submit_result_spec, _validate_arguments
from blade_agent.host._engine_compaction import resolve_compaction_ratio
from blade_agent.host.topic_assets import TopicAssetSelection, normalize_topic_asset_refs, resolve_topic_asset_refs
from blade_agent.host.memory import MemoryInjectionCoordinator
from blade_agent.host.prompting.assembler import RequiredContextLoadError
from blade_agent.host.skills.registry_query import extract_message_text
from blade_agent.host.prompting.context_projector import ContextProjector, PriorContextState
from blade_agent.host.prompting.query import user_query
from blade_agent.host.prompting.types import Absent, ContextLoadContext, ContextServices, Present, Unavailable
from blade_agent.host.sessions import ContextBuilder
from blade_agent.host.solutions import build_biz_role_owner, solution_ref_manifest_id
from blade_agent.core.runtime.types import ToolCallContext, LLMRequestConfig
from blade_agent.host.llm.client import _profile_supports_image_input_fast, _reasoning_decision, _resolve_dialect_for
from blade_agent.host.llm.compat import REASONING_LEVELS, OpenAICompat, ReasoningLevel, normalize_reasoning_level
from blade_agent.host.llm.config import LLMProfile, get_ssl_verify
from blade_agent.host.llm.errors import LLMError
from blade_agent.host.llm.model_capabilities import get_model_vision_override_epoch
from blade_agent.host.orchestrator.multimodal_policy import build_multimodal_policy
from blade_agent.server.model_request import resolve_user_model_profile
from blade_agent.server import deps, service_auth
from blade_agent.server import runner_validators
from blade_agent.server.runner_dispatch import ChatInput

if TYPE_CHECKING:
    from blade_agent.host.sessions.manager import SessionManager


def _prefix_code_fingerprint() -> str:
    from blade_agent.host.orchestrator import headless_setup, prompt, runtime_services, tool_registry_setup
    from blade_agent.host.prompting import assembler, bootstrap
    from blade_agent.host.prompting.builtin import connectors, headless, platform
    from blade_agent.host.skills import prompt_contribution as skill_prompt
    from blade_agent.host.solutions import prompt_contribution as solution_prompt
    from blade_agent.host.tool_host import prompt_contribution as tool_prompt, registry
    from . import _runner_subagents

    modules = (
        sys.modules[__name__], _runner_subagents, assembler, bootstrap, connectors,
        headless, headless_setup, platform, prompt, registry, runtime_services,
        skill_prompt, solution_prompt, tool_prompt, tool_registry_setup,
    )
    digest = hashlib.sha256()
    for module in sorted(modules, key=lambda module: module.__name__):
        digest.update(module.__name__.encode())
        digest.update(b"\0")
        digest.update(hashlib.sha256(Path(inspect.getfile(module)).read_bytes()).digest())
    return digest.hexdigest()


logger = logging.getLogger(__name__)
router = APIRouter(prefix="/internal/runner", include_in_schema=False)
_PREFIX_CODE_FINGERPRINT = _prefix_code_fingerprint()


class RunLookup(BaseModel):
    session_id: str = Field(min_length=1)
    user_id: str = Field(min_length=1)
    input: ChatInput | None = None
    environment_keys: list[str] | None = None
    registry_token: str | None = Field(default=None, repr=False)
    resume: bool = False
    effective_mode: Literal["planning", "executing"] | None = None


def _owned_session(engine: Any, lookup: RunLookup) -> Any:
    return _read_owned_session(engine, lookup.session_id, lookup.user_id)


@runner_read
def _read_owned_session(engine: Any, session_id: str, user_id: str) -> Any:
    session = _session_cache_get(engine, session_id)
    if session is None or session.user_id != user_id:
        raise HTTPException(404, "找不到会话")
    from .sessions_helpers import ensure_session_user_home

    ensure_session_user_home(engine, session)
    return session


# Session records are read several times per run: _read_owned_session,
# _read_run_input and _assemble_context each call engine.get_session, and under
# 256 concurrent lite runs that turned into 1.6s per /internal/lite/context call
# while the worker spent no CPU at all — it was queueing on the session table.
# The record only changes when the caller writes it, so a short TTL with
# identity check is enough:
#   - SessionInfo is immutable, so the cached object can be shared.
#   - A cache miss falls back to the database; a write that bypasses this cache
#     shows up within _SESSION_CACHE_TTL.
#   - Keyed by engine identity so two engines in one process never mix records.
_SESSION_CACHE_TTL = 15.0
_SESSION_CACHE_MAX = 8192
_session_cache: dict[tuple[int, str], tuple[float, Any]] = {}
_session_cache_lock = threading.Lock()


def _session_cache_get(engine: Any, session_id: str) -> Any:
    key = (id(engine), session_id)
    now = time.monotonic()
    with _session_cache_lock:
        entry = _session_cache.get(key)
        if entry is not None:
            expires_at, session = entry
            if expires_at > now:
                return session
            _session_cache.pop(key, None)
    session = engine.get_session(session_id)
    if session is not None:
        with _session_cache_lock:
            if len(_session_cache) >= _SESSION_CACHE_MAX:
                cutoff = now
                stale = [k for k, (exp, _) in _session_cache.items() if exp <= cutoff]
                for k in stale or list(_session_cache)[: _SESSION_CACHE_MAX // 4]:
                    _session_cache.pop(k, None)
            _session_cache[key] = (now + _SESSION_CACHE_TTL, session)
    return session


def _session_cache_invalidate(session_id: str | None = None) -> None:
    """Drop cached records, for callers that just wrote the session row."""
    with _session_cache_lock:
        if session_id is None:
            _session_cache.clear()
        else:
            for key in [k for k in _session_cache if k[1] == session_id]:
                _session_cache.pop(key, None)


class ModelsConfigLookup(BaseModel):
    """Caller identity Go forwards so the payload is trimmed the same way."""

    model_config = {"extra": "forbid"}
    user_id: str | None = None
    token: str | None = Field(default=None, repr=False)
    header: dict[str, str] | None = None


@router.post("/models-config")
def models_config_payload(
    lookup: ModelsConfigLookup,
    _service: None = Depends(service_auth.require_service_auth),
) -> dict[str, Any]:
    """Render the /api/config/models payload for Go to cache.

    The route exists so Go can hold one cache instead of every worker keeping
    its own, without Go re-implementing any catalogue rule.

    The caller's own models are merged into ``models`` here. Before this
    existed Go wrote ``thinkingAvailable: false`` and
    ``supportsImage: false`` for every personal model, which silently hid the
    thinking levels and image support a user had configured: the composer reads
    those fields from this payload, so the settings page and the composer
    disagreed with no error anywhere.
    """
    from blade_agent.server.routes.config import _clear_direct_service, get_models_config

    user_auth: tuple[str, dict[str, str]] | None = None
    if lookup.user_id:
        api_key = deps.get_user_model_pat(lookup.user_id) or ""
        if api_key:
            user_auth = (api_key, dict(lookup.header or {}))
    config = get_models_config(user_auth=user_auth)
    if not lookup.user_id:
        _clear_direct_service(config)
    user_models = _user_model_options(lookup.user_id) if lookup.user_id else []
    if user_models:
        # The platform default is already resolved independently of display order.
        config.models = [*user_models, *config.models]
        config.thinkingAvailable = config.thinkingAvailable or any(
            item.thinkingAvailable for item in config.models
        )
    payload = config.model_dump(mode="json")
    if user_models:
        # Marked after serialisation so the platform payload keeps its existing
        # shape: a missing flag reads as a platform model.
        by_id = {option.id for option in user_models}
        for entry in payload.get("models", []):
            if entry.get("id") in by_id:
                entry["personal"] = True
    return {"payload": payload}


def _user_model_options(user_id: str) -> list[Any]:
    """The caller's own models, rendered like platform catalogue entries."""
    from blade_agent.host.llm.config import EngineConfig
    from blade_agent.server.routes.config import _build_runtime_models_config

    try:
        store = deps.get_runtime_model_config_store().bound_to(user_id)
    except AssertionError:
        return []
    if not store.has_saved_config():
        return []
    settings = store.load_settings(EngineConfig())
    if not settings.providers:
        return []
    catalog = deps.get_model_catalog_service().get(settings, refresh_provider_ids=set())
    profiles = tuple(
        _personal_profile(user_id, item) for item in settings.model_overrides
    )
    resolved = [profile for profile in profiles if profile is not None]
    rendered = _build_runtime_models_config(
        "",
        catalog,
        tuple(resolved),
        service_provider_id=settings.active_provider_id,
    )
    return list(rendered.models)


def _personal_profile(user_id: str, override: Any) -> Any:
    """Render one configured model; a failing model must not hide the others.

    Reads the saved configuration only. A missing credential means the model
    cannot run yet, but it still belongs in the picker — hiding it made the whole
    feature look broken whenever one provider's key was absent.
    """
    from blade_agent.server import personal_models

    try:
        return personal_models.configured_profile(user_id, override.route_id)
    except (LookupError, ValueError):
        return None


@router.post("/browser-heal")
async def heal_browser(
    lookup: RunLookup,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, bool]:
    from blade_agent.server.routes.session_browser import _self_heal_browserd

    await asyncio.to_thread(_owned_session, engine, lookup)
    outcome = await _self_heal_browserd(lookup.session_id, lookup.user_id)
    return outcome._asdict()


_RUN_INPUT_FIELDS = {
    "message", "display_message", "client_request_id", "branch_tip", "start_reason",
    "input_kind", "received_at", "time_zone",
    "context_attachments", "refs", "plugin_context", "topic_asset_refs",
    "mode_override", "whatif", "command_id", "pack_event",
}


@contextmanager
def _prepare_history_conflict():
    try:
        yield
    except RequiredContextLoadError as exc:
        raise HTTPException(
            status_code=503 if exc.retryable else 422,
            detail={"code": exc.code, "source": exc.source, "user_message": exc.user_message},
        ) from exc
    except HistoryChangedDuringPreparationError as exc:
        raise HTTPException(
            status_code=409,
            detail={"code": "history_changed_during_preparation", "message": str(exc)},
        ) from exc


def _prepare_history(engine: Any, session_id: str, *, allow_append: bool = False) -> JsonlHistoryStore:
    manager: SessionManager = engine.session_manager
    if callable(getattr(manager, "prepare_history_store", None)):
        if allow_append:
            return manager.prepare_history_store(session_id, allow_append=True)
        return manager.prepare_history_store(session_id)
    return manager.history_store(session_id)


@runner_read
def _prepare_mode(engine: Any, session_id: str, branch_tip: str | None = None, *, allow_append: bool = False) -> str:
    manager = engine.session_manager
    reader = getattr(manager, "prepare_history_store", None)
    if not callable(reader):
        return manager.get_mode(session_id, branch_tip=branch_tip) if branch_tip is not None else manager.get_mode(session_id)
    return manager.mode_manager.get_mode(_prepare_history(engine, session_id, allow_append=allow_append), branch_tip)


def _branch_run_spec(entries: Sequence[dict[str, Any]], branch_tip: str | None, branch_entries: Sequence[dict[str, Any]] | None = None) -> dict[str, Any]:
    """Select a run by its persisted descendants, not its shared pre-run tip.

    The single Go writer serializes run intervals. Rewind/truncate retain their
    controls, so only nodes on the selected parent chain establish ownership.
    A run with no nodes can still supply configuration on its unchanged tip,
    but a later branch selection discards that otherwise unanchored intent.
    """
    if branch_entries is not None:
        active_ids = {entry["id"] for entry in branch_entries if entry.get("id")}
    else:
        by_id = {entry["id"]: entry for entry in entries if entry.get("id")}
        active_ids: set[str] = set()
        tip = branch_tip
        while tip and tip not in active_ids:
            active_ids.add(tip)
            tip = by_id.get(tip, {}).get("parent_id")
    starts: dict[int, dict[str, Any]] = {}
    emitted: set[int] = set()
    selected: set[int] = set()
    anchors: dict[int, str | None] = {}
    stepped: set[int] = set()
    non_branch = DETACHED_ANNOTATION_KINDS | {"session_header", "loop_started", "loop_ended", "run_rejected"}
    current: int | None = None
    selection = -1
    for index, entry in enumerate(entries):
        kind = entry.get("kind")
        if kind == "run_start":
            current = index if entry.get("run_id") else None
            if current is not None:
                starts[index] = entry
                spec = entry.get("run_spec")
                anchors[index] = spec.get("branch_tip") if isinstance(spec, dict) else None
        elif kind in {"rewind_marker", "truncate"}:
            current = None
            selection = index
        elif kind == "run_end":
            if current is not None and entry.get("run_id") == starts[current].get("run_id"):
                current = None
        elif kind in {"step_start", "step_end"}:
            if current is not None and entry.get("run_id") == starts[current].get("run_id"):
                if kind == "step_start" and current not in stepped:
                    anchors[current] = entry.get("branch_tip")
                    stepped.add(current)
                elif entry.get("branch_tip") != anchors[current]:
                    emitted.add(current)
        elif (current is not None and entry.get("id")
              and kind not in non_branch):
            emitted.add(current)
            if entry["id"] in active_ids:
                selected.add(current)
    for index, entry in reversed(starts.items()):
        spec = entry.get("run_spec")
        if not isinstance(spec, dict) or spec.get("start_reason") == "manual-compaction":
            continue
        if index in selected or (
            index not in emitted and index > selection
            and (anchors[index] or None) == (branch_tip or None)
        ):
            return spec
    return {}


def _resolve_run_input(engine: Any, lookup: RunLookup) -> ChatInput:
    return _read_run_input(engine, lookup.model_dump_json(exclude_unset=True))


@runner_read
def _read_run_input(engine: Any, encoded: str) -> ChatInput:
    """All continuation queries use explicit fields over the latest frozen run on the selected branch.

    Call from a worker thread. Raw records retain idless Go run controls.
    """
    lookup = RunLookup.model_validate_json(encoded)
    session = _owned_session(engine, lookup)
    supplied = lookup.input.model_dump(exclude_unset=True) if lookup.input else {}
    values: dict[str, Any] = {"headless": bool(getattr(session, "is_headless", False))}
    if supplied.get("message") is None or supplied.get("start_reason", "user") != "user" or "refs" not in supplied:
        store = _prepare_history(engine, lookup.session_id)
        branch_tip = supplied.get("branch_tip")
        if branch_tip is None:
            branch_tip = store.active_branch
        entries = store.raw_entries()
        frozen = _branch_run_spec(entries, branch_tip, store.branch_records(branch_tip=branch_tip) if isinstance(store, JsonlHistoryStore) else None)
        continuation = supplied.get("message") is None or supplied.get("start_reason", "user") != "user"
        if isinstance(store, PrepareHistoryStore) and isinstance(frozen, ProjectedSpec):
            fields = (set(ChatInput.model_fields) - _RUN_INPUT_FIELDS) | {"model", "refs", "plugin_context"} if continuation else {"refs"}
            frozen = store.continuation(frozen, fields)
        if "refs" in frozen:
            values["refs"] = (frozen["refs"] if continuation else
                              [ref for ref in frozen["refs"] if ref.get("provider") == "plugin"])
        if continuation:
            values["plugin_context"] = frozen.get("plugin_context")
            if "plugin_context" not in supplied and "refs" in frozen:
                supplied["refs"] = frozen["refs"]
        values.update({key: value for key, value in frozen.items()
                       if continuation and key in ChatInput.model_fields and key not in _RUN_INPUT_FIELDS})
        if continuation and not values.get("model_override") and frozen.get("model"):
            values["model_override"] = frozen["model"]
    values.update(supplied)
    return ChatInput.model_validate(values)


def _prepare_prefix_key(
    lookup: RunLookup, input: ChatInput, *, solution: Any, session: Any,
    mode: str, disabled: tuple[str, ...], replay: bool, subagent: bool,
    subagent_name: str | None, tool_registry: Any,
) -> str:
    config = getattr(lookup, "prefix_config", None)
    if (config is None or lookup.resume or input.headless or replay or subagent
            or input.start_reason in {"replay", "replay-fallback", "manual-compaction", "ask-user-resume", "parent-continuation"}):
        return ""
    values = (
        _PREFIX_CODE_FINGERPRINT, config.revision, config.publication_generation, tool_registry.schema_fingerprint(),
        lookup.session_id, lookup.user_id, getattr(session, "biz_role_id", None),
        solution.id if solution is not None else None,
        solution.layout_type if solution is not None else None,
        solution.skill_tools_enabled if solution is not None else True,
        sorted(disabled), subagent, subagent_name, input.headless, input.output_schema, replay,
        mode if USER_HIDDEN_TODO_TOOL in disabled else None,
    )
    return hashlib.sha256(json.dumps(values, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


@runner_read
def _read_model_profile(engine: Any, model: str | None, user_id: str) -> LLMProfile:
    return resolve_user_model_profile(engine, model, user_id)


def _run_spec_and_prompt(
    engine: Any, lookup: RunLookup, resolved_input: ChatInput | None = None,
    *, capabilities: dict[str, Any] | None = None,
    disable_tools_override: tuple[str, ...] | None = None,
    timing: list | None = None,
) -> tuple[dict[str, Any], Any]:
    import time as _time

    def _mark(name: str) -> None:
        # 调用方传入 timing 时只记录分段耗时，不改变行为。
        if timing is not None:
            timing.append((name, _time.perf_counter()))

    session = _owned_session(engine, lookup)
    manager = engine.session_manager
    _mark("session")
    input = resolved_input or _resolve_run_input(engine, lookup)
    _mark("run_input")
    message = input.message
    stored_message = None
    if message is None:
        # Resolve external content only for the selected last user message.
        store = _prepare_history(engine, lookup.session_id)
        if isinstance(store, PrepareHistoryStore):
            stored_message = store.last_user(input.branch_tip)
        else:
            history = store.entries(branch_tip=input.branch_tip, materialize_external=False)
            stored = next((entry for entry in reversed(history)
                           if entry.get("kind") == "message" and isinstance(entry.get("message"), dict)
                           and entry["message"].get("role") == "user"), None)
            if stored:
                stored_message = store._materialize_entry(stored)["message"]
        if stored_message:
            message = stored_message.get("_runtime_content", stored_message.get("content"))
    if message is None:
        raise HTTPException(409, "会话还没有用户消息")
    context_only = getattr(lookup, "section", "") == "context"
    mode_id = ("executing" if input.headless else
               (lookup.effective_mode if context_only else None) or input.mode_override
               or _prepare_mode(engine, lookup.session_id, input.branch_tip))
    mode = manager.mode_manager.get_spec(mode_id)
    runtime_services = engine.runtime_services
    headless = input.headless
    solution = engine.get_session_solution(lookup.session_id)
    # A caller that owns the tool policy can pass it explicitly. The lite runtime
    # does, because its tool set is the reason the session exists: deriving it
    # from the record a second time is how the prompt and the tool list ended up
    # disagreeing, with the model calling a tool that was never sent.
    session_disabled = (
        disable_tools_override
        if disable_tools_override is not None
        else tuple(getattr(session, "disable_tools", ()) or ())
    )
    if mode_id == "executing" and USER_HIDDEN_TODO_TOOL in session_disabled:
        session_disabled += ("builtin:plan_set", "builtin:plan_mark")
    subagent_name = getattr(session, "subagent_name", None)
    is_subagent = getattr(session, "parent_session_id", None) is not None
    board_store = deps.get_agent_board_store_optional()
    board_title = board_store.board_agent_title(lookup.session_id) if board_store is not None else None
    if board_title is not None:
        if headless and not lookup.resume:
            raise HTTPException(409, "旧看板启动已中断，请在看板上继续追问")
        is_subagent = True
        subagent_name = board_title
    replay = (getattr(session, "replay_state", None) or {}).get("status") == "replay" and input.start_reason != "replay-fallback"
    tools_only = replay and input.start_reason == "replay"
    prefix_key = _prepare_prefix_key(
        lookup, input, solution=solution, session=session, mode=mode_id,
        disabled=session_disabled, replay=replay, subagent=is_subagent,
        subagent_name=subagent_name, tool_registry=runtime_services._tool_registry,
    ) if getattr(lookup, "prefix_config", None) is not None and not context_only else ""
    reused = bool(prefix_key and prefix_key == getattr(lookup, "cached_prefix_key", ""))
    build_prefix = not context_only and not reused
    tool_specs = []
    if build_prefix:
        tool_filter = manager.mode_manager.get_spec("executing").tool_filter
        if headless:
            tool_filter = build_headless_tool_filter(tool_filter)
        tool_registry = build_mode_tool_registry(
            runtime_services._tool_registry, tool_filter,
            disable_tools=getattr(session, "disable_tools", ()),
        )
        if headless:
            inject_submit_result_tool(tool_registry, input.output_schema)
        tool_specs = tool_registry.list_tools()
        can_delegate = not (is_subagent or headless or replay) and any(tool.name == "fork:Agent" for tool in tool_specs)
        can_wait_commands = not replay and any(tool.name == "bash:BgBash" for tool in tool_specs)
        new_tools = [
            tool for tool in subagent_tool_specs(agents=can_delegate, commands=can_wait_commands)
            if tool.name not in session_disabled and tool.display_name not in session_disabled
        ]
        blocked_tools = SUBAGENT_BLOCKED_TOOLS if is_subagent else set()
        if can_delegate:
            blocked_tools = {"fork:Agent"}
        tool_specs = [tool for tool in tool_specs if tool.name not in blocked_tools] + new_tools
    if is_subagent:
        session_disabled += tuple(sorted(SUBAGENT_BLOCKED_TOOLS))
    workspace = runtime_services._workspace_context(lookup.session_id)
    topic_asset_note = input.topic_asset_note
    if topic_asset_note is None and input.start_reason == "user" and input.message is not None:
        if (input.topic_asset_refs):
            try:
                topic_asset_note = resolve_topic_asset_refs(manager.workspace, lookup.session_id, lookup.user_id, input.topic_asset_refs).to_dict()
            except Exception as exc:
                raise RequiredContextLoadError(
                    "topic-asset-references", not isinstance(exc, (PermissionError, ValueError)),
                    "topic-asset-references-read-failed",
                ) from exc
        else:
            topic_asset_note = TopicAssetSelection().to_dict()
    branch_tip = (input.branch_tip if input.branch_tip is not None
                  else _prepare_history(engine, lookup.session_id).active_branch)
    _mark("branch_tip")
    prompt = runtime_services._build_prompt(
        message=message, solution=solution,
        session_id=lookup.session_id,
        biz_role_id=getattr(session, "biz_role_id", None), mode=mode,
        session_user_id=lookup.user_id,
        session_dir=workspace.host_path,
        tools=tool_specs,
        registry_allowed=solution.skill_tools_enabled if solution else True,
        disable_tools=session_disabled,
        headless=input.headless,
        output_schema=input.output_schema,
        builtin_skills=runtime_services._builtin_skills,
        defer_context=True, render_system=build_prefix, capabilities=capabilities,
    )
    _mark("build_prompt")
    if context_only:
        return {
            "session_id": lookup.session_id, "user_id": lookup.user_id,
            "mode": mode_id, "message": message, "branch_tip": branch_tip,
            "start_reason": input.start_reason, "topic_asset_note": topic_asset_note,
            "disable_tools": list(session_disabled),
        }, prompt
    config = manager.get_session_config(lookup.session_id)
    model = input.model_override or mode.model_override or config.model or runtime_services.config.default_model
    effective_thinking = (input.thinking_override if input.thinking_override is not None
                          else config.enable_thinking)
    provider = None
    if not tools_only:
        profile = _read_model_profile(engine, model, lookup.user_id)
        model = profile.config_id or model
        profile = profile.with_request(LLMRequestConfig(
            enable_thinking=effective_thinking,
            reasoning_level=input.reasoning_level_override,
        ))
        multimodal = build_multimodal_policy(profile=profile, llm_config=LLMRequestConfig(model=model, api_key=profile.api_key))
        profile = replace(profile, supports_vision=multimodal.supports_image_input)
        provider = _runner_provider(profile)
    _mark("model_profile")
    prefix: dict[str, Any] = {}
    if build_prefix:
        tool_schemas = [
            item for item in tool_registry.to_llm_schema()
            if tool_registry.resolve_from_llm(item["function"]["name"]) not in blocked_tools
        ]
        tool_names = {
            item["function"]["name"]: tool_registry.resolve_from_llm(item["function"]["name"])
            for item in tool_schemas
        }
        for tool in new_tools:
            tool_schemas.append({"type": "function", "function": {
                "name": tool.display_name, "description": tool.description, "parameters": tool.parameters,
            }})
            tool_names[tool.display_name] = tool.name
        prefix = {
            "system_prompt": prompt.system_prompt + (subagent_responsibility(subagent_name) if subagent_name else ""),
            "tools": tool_schemas,
            "tool_names": tool_names,
        }
    spec = {
        "session_id": lookup.session_id,
        "user_id": lookup.user_id,
        "file_checkpoints_enabled": is_file_checkpoints_enabled() and getattr(session, "solution_id", None) == SKILL_EDITOR_SOLUTION_ID,
        "message": message,
        "model": model,
        "provider": provider,
        **prefix,
        "subagent": is_subagent,
        "disable_tools": list(session_disabled),

        "bg_host_root": str(manager.bg_logs_dir(lookup.session_id)),
        "bg_container_root": (
            "/var/blade/bg" if getattr(engine, "_uses_home_volume", lambda _user: False)(lookup.user_id)
            else str(manager.runtime_state_display_path(lookup.session_id) / "bg_logs")
        ),
        "cwd": workspace.tool_cwd,
        "runtime_home": workspace.runtime_home or (
            "/root"
        ),
        "mode": mode_id,
        "workspace_root": workspace.tool_cwd,
        "artifacts_dir": str(manager.artifacts_dir(lookup.session_id)),
        "artifacts_display": str(manager.artifacts_display_path(lookup.session_id)),
        "max_turns": runtime_services._resolve_max_turns(mode),
        "headless": input.headless,
        "branch_tip": branch_tip,
        "start_reason": input.start_reason,
        "client_request_id": input.client_request_id,
        "input_kind": input.input_kind,
        "received_at": input.received_at,
        "time_zone": input.time_zone,
        "display_message": (input.display_message if input.display_message is not None
                            else stored_message.get("content") if stored_message else message),
        "model_override": input.model_override,
        "thinking_override": effective_thinking,
        "reasoning_level_override": input.reasoning_level_override,
        "output_schema": input.output_schema,
        "submit_result_validator": runner_validators.load(engine, lookup.session_id) if headless else None,
        "compaction_preference": session.compaction_preference,
        "compaction_ratio": resolve_compaction_ratio(
            input.compaction_ratio,
            session,
            runtime_services.config.compaction_ratio,
        ),
        "app_runtime_note": input.app_runtime_note,
        "context_sources": input.context_sources,
        "context_attachments": input.context_attachments,
        "refs": input.refs,
        "plugin_context": input.plugin_context,
        "topic_asset_refs": [ref.to_dict() for ref in normalize_topic_asset_refs(input.topic_asset_refs)],
        "topic_asset_note": topic_asset_note,
        "room_note": input.room_note,
    }
    if prefix_key:
        spec["_prefix_key"] = prefix_key
        spec["_prefix_reused"] = reused
    return spec, prompt


def _runner_provider(profile: LLMProfile) -> dict[str, Any]:
    """Freeze one provider policy for root, child, plan and compaction requests.

    Personal models go through the same dialect resolution as platform models.
    Their restricted transport is selected in the Go runner by
    ``model_auth_mode == personal_key``, not by the shape of this snapshot, so
    thinking, multimodal and sampling fields must be filled in here too.
    """
    supports_vision = _profile_supports_image_input_fast(profile)
    compat = _resolve_dialect_for(profile, supports_vision=supports_vision).compat
    try:
        decision = _reasoning_decision(profile, compat)
    except LLMError as error:
        raise HTTPException(422, str(error)) from error
    if decision.wire_value is not None:
        thinking_extra, thinking_kwargs = compat.build_thinking_params(
            profile.enable_thinking, cast(ReasoningLevel | None, decision.level), decision.wire_value,
        )
    else:
        thinking_extra, thinking_kwargs = compat.build_thinking_params(
            profile.enable_thinking, cast(ReasoningLevel | None, decision.level),
        )
    tool_choice = profile.tool_choice or "omit"
    if tool_choice == "omit" and profile.send_tool_choice:
        tool_choice = "auto"
    return {
        "model": profile.model,
        "model_auth_mode": profile.model_auth_mode,
        "enable_thinking": profile.enable_thinking,
        "thinking_params": {**thinking_extra, **thinking_kwargs},
        "reasoning_fallbacks": _runner_reasoning_fallbacks(profile, compat),
        "requires_reasoning_replay": compat.requires_reasoning_replay,
        "replay_assistant_reasoning_content": compat.replay_assistant_reasoning_content,
        "replay_reasoning_details": compat.replay_reasoning_details,
        "request_timeout_seconds": profile.request_timeout_seconds,
        "verify_tls": get_ssl_verify() and profile.verify_ssl,
        "context_window": profile.context_window,
        "supports_vision": supports_vision,
        "vision_override_epoch": get_model_vision_override_epoch(profile.api_base, profile.model),
        "supports_stream_usage": compat.supports_stream_usage,
        "tool_result_image_mode": profile.tool_result_image_mode,
        "max_tokens": profile.max_tokens,
        "max_tokens_field": compat.max_tokens_field if profile.max_tokens_field in {"", "auto"} else profile.max_tokens_field,
        "tool_choice": tool_choice if compat.supports_tool_choice else "omit",
        "temperature": profile.temperature,
        "top_p": profile.top_p,
    }


def _runner_reasoning_fallbacks(profile: LLMProfile, compat: OpenAICompat) -> list[dict[str, Any]]:
    requested = normalize_reasoning_level(profile.reasoning_level) or "medium"
    if not profile.enable_thinking or requested == "off":
        return []
    rejected = _reasoning_decision(profile).wire_value
    mapped: dict[str, ReasoningLevel] = {}
    for key, value in profile.reasoning_effort_map.items():
        normalized = normalize_reasoning_level(key)
        if value and normalized is not None:
            mapped[value] = normalized
    choices: list[str] = list(dict.fromkeys([*REASONING_LEVELS[1:], *mapped]))
    target = REASONING_LEVELS.index(requested)
    result = []
    for value in choices:
        candidate_level: ReasoningLevel | None = mapped.get(value) or normalize_reasoning_level(value)
        if candidate_level is None or candidate_level == "off" or value == rejected:
            continue
        rank = REASONING_LEVELS.index(candidate_level)
        extra, kwargs = compat.build_thinking_params(True, candidate_level, value)
        result.append({"value": value, "preference": abs(rank - target) * len(REASONING_LEVELS) - rank,
                       "thinking_params": {**extra, **kwargs}})
    return result


def _runner_extra_body(profile: LLMProfile) -> dict[str, Any]:
    body: dict[str, Any] = {}
    if profile.provider_order and "openrouter.ai" in profile.api_base.lower():
        body["provider"] = {"order": list(profile.provider_order)}
    body.update(profile.extra_body)
    return body


def _run_spec(engine: Any, lookup: RunLookup) -> dict[str, Any]:
    return _run_spec_and_prompt(engine, lookup)[0]


async def load_context_atoms(
    lookup: RunLookup,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
    prepared: tuple[dict[str, Any], Any] | None = None,
    resolved_input: ChatInput | None = None,
    root_memory_in_go: bool = False,
) -> dict[str, Any]:
    with runner_read_scope():
        if prepared is None:
            resolved_input = await asyncio.to_thread(_resolve_run_input, engine, lookup)
            spec, prompt = await asyncio.to_thread(_run_spec_and_prompt, engine, lookup, resolved_input)
            registry_token = await _registry_token(lookup)
        else:
            spec, prompt = prepared
            registry_token = lookup.registry_token
        frozen_input = (lookup.input or ChatInput()).model_copy(update={"topic_asset_note": spec["topic_asset_note"]})
        lookup = lookup.model_copy(update={"input": frozen_input})
        memory_state: dict[str, Any] = {}
        recommendation: dict[str, Any] = {}
        assembly, _ = await _assemble_context(
            engine, lookup, prompt, spec["message"], "root", spec["branch_tip"], spec["start_reason"],
            memory_state=memory_state, registry_token=registry_token, recommendation=recommendation,
            root_memory_in_go=root_memory_in_go,
            resolved_input=resolved_input.model_copy(update={"topic_asset_note": spec["topic_asset_note"]})
            if resolved_input is not None else None,
        )
        atoms = [_serialize_atom(item) for item in assembly.contexts]
        injected = memory_state.get("injection_result", {}).get("injected", [])
        hit_ids = sorted({int(item["id"]) for item in injected if str(item.get("id", "")).isdigit() and int(item["id"]) > 0})
        for atom in atoms:
            if atom["name"] == "memory" and atom["status"] == "present":
                atom["memory_hit_ids"] = hit_ids
        result: dict[str, Any] = {"atoms": atoms, "contexts_frozen": getattr(assembly, "contexts_frozen", False)}
        if recommendation:
            result["skill_recommendation_input"] = recommendation
        if "recall_input" in memory_state:
            result["memory_recall_input"] = memory_state["recall_input"]
        return result


def _serialize_atom(item: Any) -> dict[str, Any]:
    result = item.result
    if isinstance(result, Present):
        status, value, error_code = "present", asdict(result.value), None
    elif isinstance(result, Unavailable):
        status, value, error_code = "unavailable", None, result.error_code
    else:
        assert isinstance(result, Absent)
        status, value, error_code = "absent", None, None
    return {
        "name": item.name, "order": item.order, "status": status,
        "value": value, "error_code": error_code,
        "update_format": item.update_format,
        "injection_policy": item.injection_policy,
        "retained_value": asdict(item.retained_value) if item.retained_value else None,
    }


async def _assemble_context(
    engine: Any, lookup: RunLookup, prompt: Any, message: Any,
    loop_name: str, branch_tip: str | None, start_reason: str,
    *, registry_token: str | None, memory_state: dict[str, Any] | None = None,
    resolved_input: ChatInput | None = None,
    recommendation: dict[str, Any] | None = None,
    root_memory_in_go: bool = False,
    drop_services: frozenset[str] | None = None,
) -> tuple[Any, ContextBuilder | None]:
    snapshot = getattr(prompt, "assemble_context", None)
    runtime_services = await asyncio.to_thread(lambda: engine.runtime_services)
    if snapshot is None:
        return await runtime_services._complete_prompt_assembly(prompt), None
    def read_session_context() -> tuple[Any, Any, Any, Any, bool]:
        history_store = _prepare_history(engine, lookup.session_id, allow_append=loop_name != "root")
        return (
            history_store, engine.get_session_solution(lookup.session_id), _owned_session(engine, lookup),
            engine.session_manager.read_channel_context(
                lookup.session_id, lookup.input.client_request_id
            ) if loop_name == "root" and lookup.input and lookup.input.client_request_id else None,
            isinstance(history_store, JsonlHistoryStore) and history_store.has_import_boundary(),
        )

    history_store, solution, session, channel_context, imported_history = await asyncio.to_thread(read_session_context)
    builder = ContextBuilder(history_store)
    prior = (
        await asyncio.to_thread(history_store.prior_values, branch_tip)
        if loop_name == "root" and isinstance(history_store, PrepareHistoryStore) else
        await asyncio.to_thread(
            ContextProjector().prior_state,
            context_builder=builder, branch_tip=branch_tip, loop_name=loop_name,
        )
        if loop_name == "root" else PriorContextState()
    )
    input = (resolved_input or await asyncio.to_thread(_resolve_run_input, engine, lookup)
             if loop_name == "root" else lookup.input)
    topic_asset_note = TopicAssetSelection.from_dict(input.topic_asset_note) if input and input.topic_asset_note is not None else None
    if loop_name != "root":
        root_prior = (
            await asyncio.to_thread(history_store.prior_values, None, frozenset({"agent-identity", "topic-asset-references"}))
            if isinstance(history_store, PrepareHistoryStore) else
            await asyncio.to_thread(
                ContextProjector().prior_state,
                context_builder=builder, branch_tip=None, loop_name="root",
            )
        )
        root_identity = root_prior.values.get("agent-identity")
        if root_identity is not None:
            prior = PriorContextState(values={"agent-identity": root_identity})
        root_assets = root_prior.values.get("topic-asset-references")
        topic_asset_note = (TopicAssetSelection.from_dict({"refs": root_assets.value.source.data.get("refs"), "content": root_assets.value.content})
                            if root_assets and root_assets.value else TopicAssetSelection())
    biz_role_owner = build_biz_role_owner(
        solution_ref_manifest_id(solution.ref) if solution and solution.ref else (
            solution.id if solution else None
        ),
        getattr(session, "biz_role_id", None),
    )
    services = runtime_services._build_context_services(
        session_id=lookup.session_id,
        user_workspace=snapshot.workspace.host_path,
        user_id=lookup.user_id,
        message=message,
        memory_enabled=bool(getattr(session, "memory_enabled", True)),
        memory_state=memory_state,
        biz_role_owner=biz_role_owner,
        registry_allowed=solution.skill_tools_enabled if solution else True,
        app_runtime_note=input.app_runtime_note if input else None,
        topic_asset_refs=input.topic_asset_refs if input else None,
        topic_asset_note=topic_asset_note,
        room_note=input.room_note if input else None,
        runtime_notes_active=start_reason not in {"ask-user-resume", "parent-continuation"},
        channel_context=channel_context,
    )
    if root_memory_in_go and loop_name == "root" and memory_state is not None and services.memory_recall is not None:
        async def defer_memory(ctx: ContextLoadContext) -> str:
            # The loader calls this only for a fresh, applicable recall. Keep the
            # normal absent/prior/frozen atoms entirely in the Python assembler.
            previous = ctx.prior.get("memory")
            memory_state["recall_input"] = {
                "query": ctx.user_query,
                "biz_role_owner": biz_role_owner or "",
                "min_score": getattr(getattr(runtime_services, "_memory_service", None), "min_score", 0.3),
                "prior_value": asdict(previous.value) if previous and previous.value and previous.model_visible else None,
            }
            return ""

        services = replace(services, memory_recall=defer_memory)
    if loop_name == "root" and lookup.environment_keys is not None:
        async def run_environment_keys(_ctx: ContextLoadContext) -> list[str]:
            return ["__FULL_BASELINE__", *sorted(set(lookup.environment_keys or []))]
        services = replace(services, environment_keys=run_environment_keys)
    if drop_services:
        # A runtime without an environment for a source clears that fetcher
        # instead of branching inside the loader. None already means "the host
        # did not wire this", which the loaders answer with Absent, so the
        # projection keeps one code path for both runtimes.
        services = replace(
            services, **{name: None for name in drop_services if hasattr(services, name)}
        )
    if loop_name != "root":
        memory_store = getattr(runtime_services, "_memory_store", None)

        async def child_memory(_ctx: ContextLoadContext) -> Any:
            if memory_store is None:
                return None
            return await asyncio.to_thread(
                MemoryInjectionCoordinator(memory_store).inject,
                user_id=lookup.user_id,
                skill_name=getattr(lookup, "skill_id", "") or None,
            )

        services = ContextServices(
            memory_recall=(child_memory if memory_store is not None
                           and bool(getattr(session, "memory_enabled", True)) else None),
            user_profile=services.user_profile,
            agent_customization=services.agent_customization,
            sandbox_agents_md=services.sandbox_agents_md,
            group_instruction=services.group_instruction,
            topic_assets=services.topic_assets,
            topic_asset_references=services.topic_asset_references,
        )
    load = ContextLoadContext(
        snapshot=snapshot,
        session_id=lookup.session_id,
        user_id=lookup.user_id,
        loop_name=loop_name,
        start_reason=start_reason,
        input_kind=input.input_kind if input else None,
        branch_tip=branch_tip,
        user_message=message,
        user_query=user_query(message),
        skill_refs=tuple(ref for ref in input.refs if ref.get("provider") == "skill") if input else (),
        imported_history=imported_history,
        prior=prior.values,
        services=services,
        shared=snapshot.shared,
    )
    with scoped_run_registry_token(lookup.session_id, registry_token):
        assembly = await runtime_services._complete_prompt_assembly(prompt, load)
    if recommendation is not None:
        previous = prior.values.get("skill-recommendations")
        recommendation.update(
            is_root=loop_name == "root",
            frozen=getattr(assembly, "contexts_frozen", False),
            registry_allowed=snapshot.registry_allowed,
            bash_disabled=snapshot.is_tool_disabled("bash:Bash", "Bash"),
            input_kind=load.input_kind,
            start_reason=start_reason,
            search_query=extract_message_text(message) if load.user_query else "",
            display_query=load.user_query or "",
            prior_value=asdict(previous.value) if previous and previous.value else None,
        )
    return assembly, builder


async def get_run_spec(
    lookup: RunLookup,
    _service: None = None,
    engine: Any = Depends(deps.get_engine),
) -> dict[str, Any]:
    request = PrepareLookup.model_validate(lookup.model_dump(exclude_unset=True))
    return (await prepare_run(request.model_copy(update={"section": "spec"}), engine=engine))["spec"]


@router.post("/start-transition-preview")
async def preview_start_transition(
    lookup: RunLookup,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, Any]:
    from blade_agent.server.runner_start_transition import preview_start_transition as preview
    def read() -> dict[str, Any]:
        _owned_session(engine, lookup)
        input = lookup.input or ChatInput()
        return preview(engine, lookup.session_id, whatif=input.whatif, branch_tip=input.branch_tip)
    return await asyncio.to_thread(read)


@router.post("/start-transition-files")
async def commit_start_transition_files(
    lookup: RunLookup,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, Any]:
    from blade_agent.host._async_io import run_sync_cancellation_safe
    from blade_agent.server.runner_start_transition import commit_start_files
    def write() -> dict[str, Any]:
        _owned_session(engine, lookup)
        return commit_start_files(engine, lookup.session_id, whatif=lookup.input.whatif if lookup.input else None)
    return await run_sync_cancellation_safe(write)


async def _registry_token(lookup: RunLookup) -> str | None:
    def read() -> str | None:
        store = deps._api_key_store
        return store.first_active_v3_plaintext(lookup.user_id) if store is not None else None
    return (await asyncio.to_thread(read)) or lookup.registry_token


class ChildSpecLookup(RunLookup):
    loop_name: str = Field(min_length=1)
    prompt: str = Field(min_length=1)
    skill_id: str = ""


class SpawnSubagentLookup(RunLookup):
    intent: SpawnIntent


@router.post("/prepare-subagent")
async def prepare_subagent_session(
    lookup: SpawnSubagentLookup,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, Any]:
    parent = await asyncio.to_thread(_owned_session, engine, lookup)
    return await prepare_subagent(engine, parent, lookup.intent)


@router.post("/child-spec")
async def get_child_spec(
    lookup: ChildSpecLookup,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, Any]:
    def build() -> tuple[Any, list[dict[str, Any]], dict[str, str], list[str]]:
        session = _owned_session(engine, lookup)
        manager = engine.session_manager
        mode_id = lookup.effective_mode or _prepare_mode(engine, lookup.session_id, allow_append=True)
        mode = manager.mode_manager.get_spec(mode_id)
        runtime_services = engine.runtime_services
        registry = build_mode_tool_registry(
            runtime_services._tool_registry, mode.tool_filter,
            disable_tools=getattr(session, "disable_tools", ()),
        )
        schemas = registry.to_llm_schema()
        tool_names = {
            item["function"]["name"]: runtime
            for item in schemas
            if (runtime := registry.resolve_from_llm(item["function"]["name"]))
            and runtime.partition(":")[0] not in {"fork", "workflow"}
            and runtime not in SUBAGENT_TOOLS
            and not ((lookup.loop_name.startswith("workflow:") or getattr(session, "parent_session_id", None))
                     and runtime == "builtin:AskUserQuestion")
        }
        tools = [item for item in schemas if item["function"]["name"] in tool_names]
        tool_specs = [item for item in registry.list_tools() if item.name in tool_names.values()]
        solution = engine.get_session_solution(lookup.session_id)
        skill_layer = None
        active_skill_id = None
        aliases: tuple[str, ...] = ()
        if lookup.skill_id:
            skill_registry = runtime_services._skill_registry
            root = manager.sandbox_skill_root(lookup.session_id)
            meta = next((item for item in skill_registry.get_session_skills(root)
                         if lookup.skill_id in item.aliases()), None) if skill_registry else None
            if meta is None:
                builtins = runtime_services._builtin_skills
                meta = next((item for item in builtins or () if lookup.skill_id in item.aliases()), None)
            if meta is None:
                raise HTTPException(404, f"skill '{lookup.skill_id}' is not available in this solution")
            body_path = (Path(meta.source_dir) / "SKILL.md"
                         if getattr(meta, "source_kind", "host") == "container" and meta.source_dir
                         else Path(meta.md_path))
            skill_layer = f"<skill-context>\n{body_path.read_text(encoding='utf-8')}\n</skill-context>"
            active_skill_id, aliases = meta.skill_id, meta.aliases()
        session_disabled = tuple(getattr(session, "disable_tools", ()) or ())
        prompt = runtime_services._build_prompt(
            message=lookup.prompt, solution=solution,
            session_id=lookup.session_id,
            biz_role_id=getattr(session, "biz_role_id", None), mode=mode,
            session_user_id=lookup.user_id,
            session_dir=runtime_services._workspace_context(lookup.session_id).host_path,
            tools=tool_specs,
            defer_context=True,
            registry_allowed=solution.skill_tools_enabled if solution else True,
            disable_tools=session_disabled,
            child_agent=True,
            loop_name=lookup.loop_name,
            child_skill_layer=skill_layer,
            active_skill_id=active_skill_id,
            active_skill_aliases=aliases,
            builtin_skills=runtime_services._builtin_skills,
        )
        return prompt, tools, tool_names, list(session_disabled)

    with _prepare_history_conflict(), runner_read_scope():
        prompt, tools, tool_names, disabled = await asyncio.to_thread(build)
        assembly, _ = await _assemble_context(
            engine, lookup, prompt, lookup.prompt, lookup.loop_name, None, "child-start",
            registry_token=await _registry_token(lookup),
        )
        manager: SessionManager = engine.session_manager
        if callable(getattr(manager, "prepare_history_store", None)):
            store = await asyncio.to_thread(manager.prepare_history_store, lookup.session_id, allow_append=True)
            await asyncio.to_thread(store.validate_prefix)
        return {"system_prompt": assembly.system_prompt, "tools": tools,
                "disable_tools": disabled,
                "tool_names": tool_names, "context_loop_name": lookup.loop_name,
                "context_atoms": [_serialize_atom(item) for item in assembly.contexts]}


class FlowPrepare(RunLookup):
    skill_id: str = Field(min_length=1)
    flow: str = "main"
    inputs: dict[str, Any] | None = None


def _flow_step_wire(step: Any) -> dict[str, Any]:
    """FlowStep → Go runner 用的 JSON。命令的 ``{{id}}`` 展开(引号上下文 → 环境变量)在这里做好,
    Go 端只按 refs 填环境变量,不再实现一遍 shell 引号规则。"""
    from blade_agent.host.resources.flow import shell_command

    item: dict[str, Any] = {"id": step.id, "type": step.type, "description": step.description}
    if step.type == "agent":
        item.update(prompt=step.prompt, skill=step.skill)
    elif step.type == "end":
        item["output"] = step.output
    elif step.type == "parallel":
        item["branches"] = [[_flow_step_wire(sub) for sub in branch] for branch in step.branches]
    if step.type in ("command", "choice") and step.command.strip():
        text, refs = shell_command(step.command)
        item.update(command=step.command, shell=text, refs=refs)
    if step.type == "choice":
        item.update(
            prompt=step.prompt,
            then=[_flow_step_wire(sub) for sub in step.then],
            **{"else": [_flow_step_wire(sub) for sub in step.else_]},
            else_stop=step.else_stop,
            else_output=step.else_output,
        )
    return item


@router.post("/workflow-prepare")
async def prepare_workflow(
    request: FlowPrepare,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, Any]:
    """Go runner 跑技能固定流程前的准备:``prepare_flow`` 定位技能、
    校验流程、让绑定的技能就位、校验输入、组环境变量;流程校验只有 Python 一份。"""
    await asyncio.to_thread(_owned_session, engine, request)
    # 绑定技能不在会话里时要用用户身份从 Hub 拉;不带凭据 Hub 按匿名 404,报「未安装或无权访问」
    with scoped_run_registry_token(request.session_id, await _registry_token(request)):
        plan = await engine.resources.prepare_flow(
            request.session_id, request.skill_id, request.flow, request.inputs
        )
    if isinstance(plan, str):
        raise HTTPException(422, plan)
    return {
        "label": plan.label,
        "steps": await asyncio.to_thread(lambda: [_flow_step_wire(step) for step in plan.flow.steps]),
        "ctx": plan.ctx,
        "note": plan.note,
        "env": plan.env,
        "result": plan.flow.result,
    }


def _read_get_credential(
    lookup: RunLookup, engine: Any, profile: LLMProfile | None = None,
    *, resolved_input: ChatInput | None = None,
) -> dict[str, Any]:
    session = _owned_session(engine, lookup)
    supplied = lookup.input
    input = resolved_input or supplied
    model = input.model_override if input is not None else None
    if not model:
        if resolved_input is not None:
            input = resolved_input
        elif supplied is not None and supplied.message is not None and supplied.start_reason == "user":
            # Fresh user input can only inherit plugin refs, which credentials do not use.
            input = supplied
            if "headless" not in supplied.model_fields_set:
                input = supplied.model_copy(update={"headless": bool(getattr(session, "is_headless", False))})
        else:
            input = _resolve_run_input(engine, lookup)
        model = input.model_override
        if not model:
            manager = engine.session_manager
            mode_id = "executing" if input.headless else input.mode_override or _prepare_mode(engine, lookup.session_id, input.branch_tip)
            mode = manager.mode_manager.get_spec(mode_id)
            config = manager.get_session_config(lookup.session_id)
            model = mode.model_override or config.model or engine.runtime_services.config.default_model
    profile = profile or _read_model_profile(engine, model, lookup.user_id)
    env = deps.compose_blade_cli_env(lookup.user_id, session_id=lookup.session_id)
    return {
        "llm_api_key": profile.api_key,
        "llm_api_base": profile.api_base,
        "llm_proxy_url": profile.proxy_url,
        "llm_headers": dict(profile.extra_headers),
        "llm_extra_body": _runner_extra_body(profile),
        "blade_api_token": env.get("BLADE_API_TOKEN"),
    }


class ToolEnvLookup(RunLookup):
    runtime_env: dict[str, str] | None = None


def _read_resolve_tool_env(lookup: ToolEnvLookup, engine: Any) -> dict[str, Any]:
    _owned_session(engine, lookup)
    resolver = getattr(engine.runtime_services, "_env_resolver", None)
    env = (resolver(lookup.session_id, None, runtime_env=lookup.runtime_env or {}) if callable(resolver)
           else deps.compose_blade_cli_env(lookup.user_id, session_id=lookup.session_id))
    return {"env": {str(key): str(value) for key, value in cast(dict[str, str], env).items()}}


class PlatformToolCall(RunLookup):
    loop_name: str = Field(default="root", min_length=1)
    name: str = Field(min_length=1)
    arguments: dict[str, Any] = Field(default_factory=dict)
    tool_call_id: str | None = None


@router.post("/platform-tool")
async def call_platform_tool(
    payload: PlatformToolCall,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, Any]:
    def scoped_registry() -> Any:
        session = _owned_session(engine, payload)
        manager = engine.session_manager
        mode_id = payload.effective_mode or _prepare_mode(engine, payload.session_id)
        mode = manager.mode_manager.get_spec(mode_id)
        registry = build_mode_tool_registry(
            engine.runtime_services._tool_registry, mode.tool_filter,
            disable_tools=getattr(session, "disable_tools", ()),
        )
        return registry, mode_id

    registry, mode_id = await asyncio.to_thread(scoped_registry)
    if payload.name not in registry.list_runtime_names():
        message = ("当前处于规划模式，只能使用会话允许的只读工具、AskUserQuestion 和 plan_set。"
                   if mode_id == "planning" else f"Tool '{payload.name}' is not registered.")
        return {"result": {"output": json.dumps({"error": message}, ensure_ascii=False),
                           "is_error": True}, "append_records": []}
    local = payload.name.rsplit(":", 1)[-1]
    if not payload.name.startswith("mcp_") and local in {"Bash", "BgBash", "Read", "Write", "Edit", "Ls", "Grep"}:
        raise HTTPException(400, "工具必须由执行环境处理")
    runtime_services = await asyncio.to_thread(lambda: engine.runtime_services)
    workspace = await asyncio.to_thread(runtime_services._workspace_context, payload.session_id)
    context = ToolCallContext(
        session_id=payload.session_id, loop_name=payload.loop_name, cwd=workspace.tool_cwd,
        workspace_root=str(workspace.host_path), runtime_home=workspace.runtime_home,
         tool_call_id=payload.tool_call_id,
        mode=mode_id,
    )
    registry_token = await _registry_token(payload)
    history_dir = await asyncio.to_thread(engine.session_manager.history_dir, payload.session_id)
    with (scoped_run_registry_token(payload.session_id, registry_token),
          capture_pending_history_records(history_path=history_dir / "session.jsonl") as pending_records):
        if local == "CD" and not payload.name.startswith("mcp_"):
            result = await runtime_services._tool_registry.call_tool_for_runner(
                payload.name, payload.arguments, context=context,
            )
            change = (result.metadata or {}).get("workspace_change")
            records = ([{"kind": "workspace_change", "loop_name": payload.loop_name, "data": change}]
                       if not result.is_error and isinstance(change, dict) else [])
        else:
            result = await registry.call_tool(
                payload.name, payload.arguments, context=context,
            )
            records = []
    return {"result": asdict(result), "append_records": [*records, *pending_records]}


class WorkspaceCommit(RunLookup):
    record_id: str = Field(min_length=1)


class SubmitResultValidation(RunLookup):
    model_config = ConfigDict(extra="forbid")

    arguments: dict[str, Any]
    output_schema: dict[str, Any] | None = None


@router.post("/validate-submit-result")
async def validate_submit_result(
    payload: SubmitResultValidation,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, str | None]:
    def check() -> str | None:
        _owned_session(engine, payload)
        schema = build_submit_result_spec(payload.output_schema).parameters
        error = _validate_arguments(payload.arguments, schema)
        if error or str(payload.arguments.get("err_msg") or "").strip():
            return error
        return None

    error = await asyncio.to_thread(check)
    if error or str(payload.arguments.get("err_msg") or "").strip():
        return {"error": error}
    return {"error": await runner_validators.validate(
        engine, payload.session_id, payload.user_id, payload.arguments,
    )}


@router.post("/commit-workspace-change")
async def commit_workspace_change(
    payload: WorkspaceCommit,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, bool]:
    def commit() -> dict[str, bool]:
        session = _owned_session(engine, payload)
        if getattr(session, "chat_group_id", None) is not None:
            raise HTTPException(409, "当前会话使用分组共享目录，不能切换工作目录")
        record = next((entry for entry in engine.get_messages(payload.session_id)
                       if entry.get("id") == payload.record_id
                       and entry.get("kind") == "workspace_change"), None)
        change = record.get("data") if record else None
        target = change.get("to") if isinstance(change, dict) else None
        if not isinstance(target, str) or not target:
            raise HTTPException(409, "工作目录变更记录不存在")
        # Creating a project from a conversation links the session first, then the
        # runner confirms this very record. The project already owns that
        # workspace, so there is no standalone path to update.
        project_path = engine.session_manager.project_workspace_path(payload.session_id)
        if project_path is not None:
            if project_path != target:
                raise HTTPException(409, "当前会话已属于项目，不能切换项目工作目录")
            return {"ok": True}
        engine.session_manager.update_workspace_path(payload.session_id, target)
        return {"ok": True}
    return await asyncio.to_thread(commit)


@router.post("/convert-rich-file")
async def convert_rich_file(
    request: Request,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, Any]:
    session_id = request.headers.get("X-Runner-Session-ID", "")
    user_id = request.headers.get("X-Runner-User-ID", "")
    pages = request.headers.get("X-Runner-Pages") or None
    image_preview = request.headers.get("X-Runner-Image-Preview") == "true"
    if not session_id or not user_id:
        raise HTTPException(400, "缺少文件转换参数")
    await asyncio.to_thread(_owned_session, engine, RunLookup(session_id=session_id, user_id=user_id))
    if request.headers.get("content-type") != "application/pdf":
        raise HTTPException(400, "只支持 PDF 转换")
    try:
        expected_size = int(request.headers["content-length"])
    except (KeyError, ValueError) as exc:
        raise HTTPException(400, "缺少有效的 PDF 文件长度") from exc
    checksum = request.headers.get("X-Runner-Content-SHA256", "")
    if expected_size < 0 or len(checksum) != 64 or any(c not in "0123456789abcdef" for c in checksum):
        raise HTTPException(400, "PDF 文件长度或校验信息无效")

    def convert(path: Path) -> dict[str, Any]:
        from blade_agent.host.tool_host._artifact_helpers import render_pdf_pages_as_data_urls
        from blade_agent.host.tool_host._document_readers import read_document
        from blade_agent.host.tool_host.file_ops import _pdf_text_effectively_empty

        try:
            content, metadata = read_document(path, pages=pages)
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        if image_preview and pages and _pdf_text_effectively_empty(content):
            urls, total_pages = render_pdf_pages_as_data_urls(path, pages=pages)
            if urls:
                return {
                    "content": content, "metadata": metadata,
                    "extra_content": [{"type": "image_url", "image_url": {"url": url}}
                                      for url in urls],
                    "total_pages": total_pages, "preview_pages": len(urls),
                }
        return {"content": content, "metadata": metadata}

    resources = ExitStack()
    try:
        def open_input():
            directory = resources.enter_context(tempfile.TemporaryDirectory(prefix="runner-pdf-"))
            path = Path(directory) / "document.pdf"
            return path, resources.enter_context(path.open("wb"))

        path, target = await run_sync_cancellation_safe(open_input)
        digest = hashlib.sha256()
        received = 0

        def write_chunk(chunk: bytes) -> None:
            target.write(chunk)
            digest.update(chunk)

        async for chunk in request.stream():
            received += len(chunk)
            if received > expected_size:
                raise HTTPException(400, "PDF 文件长度不匹配")
            await run_sync_cancellation_safe(write_chunk, chunk)
        await run_sync_cancellation_safe(target.close)
        if received != expected_size or digest.hexdigest() != checksum:
            raise HTTPException(400, "PDF 文件不完整或读取期间已改变")
        return await run_sync_cancellation_safe(convert, path)
    except OSError as exc:
        if exc.errno in {errno.ENOSPC, errno.EDQUOT}:
            raise HTTPException(507, "临时存储空间不足，无法读取 PDF") from exc
        raise
    finally:
        await run_sync_cancellation_safe(resources.close)


class PrefixConfiguration(BaseModel):
    revision: int
    publication_generation: int


class PrepareLookup(ToolEnvLookup):
    root_memory_in_go: bool = False
    section: Literal["all", "spec", "credential", "env", "context"] = "all"
    prefix_config: PrefixConfiguration | None = None
    cached_prefix_key: str = ""
    recovering: bool = False


@contextmanager
def _observe_prepare(lookup: PrepareLookup):
    started = perf_counter()
    phases: dict[str, float] = {}
    status = 200

    @contextmanager
    def phase(name: str):
        phase_started = perf_counter()
        try:
            yield
        finally:
            phases[name] = (perf_counter() - phase_started) * 1000

    try:
        yield phase
    except HTTPException as exc:
        status = exc.status_code
        raise
    except asyncio.CancelledError:
        status = 499
        raise
    except Exception:
        status = 500
        raise
    finally:
        total_ms = (perf_counter() - started) * 1000
        if total_ms >= 500 or logger.isEnabledFor(logging.DEBUG):
            timings = {name: round(ms, 2) for name, ms in phases.copy().items()}
            logger.log(
                logging.WARNING if total_ms >= 500 else logging.DEBUG,
                "runner prepare section=%s status=%d total_ms=%.2f phases_ms=%s",
                lookup.section, status, total_ms, timings,
                extra={"prepare_ms": timings, "prepare_total_ms": round(total_ms, 2),
                       "prepare_section": lookup.section, "prepare_status": status},
            )


@router.post("/prepare")
async def prepare_run(
    lookup: PrepareLookup,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, Any]:
    with _observe_prepare(lookup) as phase, _prepare_history_conflict(), runner_read_scope():
        manager: SessionManager | None = getattr(engine, "session_manager", None)
        history_reader = (manager.prepare_history_store
                          if manager is not None and callable(getattr(manager, "prepare_history_store", None))
                          else None)
        def read() -> tuple[dict[str, Any], Any, ChatInput | None, PrepareHistoryStore | None]:
            with phase("session_history_open"):
                _owned_session(engine, lookup)
                uses_history = lookup.section in {"all", "spec", "context"} or (
                    lookup.section == "credential" and not (lookup.input and lookup.input.model_override)
                )
                history = history_reader(lookup.session_id) if uses_history and history_reader is not None else None
            value: dict[str, Any] = {}
            prompt = None
            resolved_input = None
            if lookup.section in {"all", "spec", "context"}:
                with phase("spec_prefix_prompt"):
                    if lookup.section == "spec":
                        spec = _run_spec(engine, lookup)
                    else:
                        resolved_input = _resolve_run_input(engine, lookup)
                        runtime_services = getattr(engine, "runtime_services", None)
                        resolve_capabilities = getattr(runtime_services, "resolve_prompt_capabilities", None)
                        capabilities = (resolve_capabilities(lookup.user_id) if callable(resolve_capabilities)
                                        and (resolved_input is None or resolved_input.start_reason not in {"manual-compaction", "replay"}) else None)
                        if capabilities is not None:
                            value["capabilities"] = capabilities
                        spec, prompt = _run_spec_and_prompt(engine, lookup, resolved_input, capabilities=capabilities)
                        if "_prefix_key" in spec:
                            value["prefix_key"] = spec.pop("_prefix_key")
                            value["prefix_reused"] = spec.pop("_prefix_reused")
                if lookup.section in {"all", "spec"}:
                    with phase("sandbox_spec"):
                        from blade_agent.host.sandbox.runner_spec import runner_sandbox_spec
                        runtime = engine._execution_runtime.runtime_for_session(lookup.session_id)
                        provider = runtime.sandbox.provider
                        sandbox_spec = runner_sandbox_spec(provider)
                        if "sandbox_service" not in sandbox_spec:
                            raise RuntimeError("sandbox runner configuration did not resolve through BSS")
                        spec["sandbox_service_spec"] = sandbox_spec["sandbox_service"]
                        spec["bg_wrapper_path"] = sandbox_spec["bg_wrapper_path"]
                        spec["bg_container_root"] = provider._background.container_root()
                value["spec"] = spec
            with phase("credentials_tool_env"):
                tools_only = lookup.section == "all" and spec.get("start_reason") == "replay" and spec.get("provider") is None
                if tools_only:
                    env = deps.compose_blade_cli_env(lookup.user_id, session_id=lookup.session_id)
                    value["credential"] = {"blade_api_token": env.get("BLADE_API_TOKEN")}
                elif lookup.section in {"all", "credential"}:
                    value["credential"] = _read_get_credential(lookup, engine, resolved_input=resolved_input)
                if lookup.section in {"all", "env"}:
                    value.update(_read_resolve_tool_env(lookup, engine))
            return value, prompt, resolved_input, history

        from blade_agent.host.sandbox.cluster_route import SandboxCapacityUnavailable

        try:
            value, prompt, resolved_input, history = await asyncio.to_thread(read)
        except SandboxCapacityUnavailable as exc:
            raise HTTPException(status_code=503, detail={"code": "sandbox_capacity_unavailable"}) from exc
        sync_plugins = (
            lookup.section in {"all", "spec"} and not (lookup.resume or lookup.recovering)
            and value["spec"].get("start_reason") not in {"manual-compaction", "replay", "recovery", "recover"}
            and getattr(engine, "_resources", None) is not None
        )
        load_context = lookup.section == "context" or (
            lookup.section == "all" and value["spec"].get("start_reason") != "manual-compaction"
            and not (value["spec"].get("start_reason") == "replay" and value["spec"].get("provider") is None)
        )
        if sync_plugins or load_context:
            with phase("registry_token_plugin_sync"):
                registry_token = await _registry_token(lookup)
                if sync_plugins:
                    # AccountSync.ensure only schedules its loop-owned background task.
                    with without_runner_reads(), scoped_run_registry_token(lookup.session_id, registry_token):
                        engine._resources.sync.ensure(lookup.session_id)
        if load_context:
            with phase("context_atoms"):
                context_fields = {"registry_token": registry_token}
                if "env" in value:
                    context_fields["environment_keys"] = sorted(value["env"])
                lookup = lookup.model_copy(update=context_fields)
                value.update(await load_context_atoms(
                    lookup, engine=engine, prepared=(value["spec"], prompt), resolved_input=resolved_input,
                    root_memory_in_go=lookup.root_memory_in_go,
                ))
        if history is not None:
            with phase("final_validate"):
                await asyncio.to_thread(history.validate)
                value["history_version"] = history.fingerprint if history._identity is not None else "missing"
        return value


@router.post("/prepare-sandbox")
async def prepare_sandbox(
    lookup: RunLookup,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, object]:
    """Prepare execution assets only when the runner first uses its sandbox."""
    import grpc

    provider, account = await _sandbox_execution_provider(lookup, engine)
    try:
        try:
            container_id = await provider._ensure_container()
        except grpc.aio.AioRpcError as exc:
            if exc.code() != grpc.StatusCode.UNAVAILABLE:
                raise
            from blade_agent.host.sandbox import cluster_route

            stale_endpoint = provider.runner_route.get("grpcEndpoint")
            sandbox_subject = provider._sandbox_user_id
            cluster_route.invalidate_sandbox_route(sandbox_subject)
            fresh_route = await asyncio.to_thread(
                cluster_route.resolve_sandbox_route, sandbox_subject
            )
            if fresh_route is None or fresh_route.grpc_endpoint == stale_endpoint:
                raise
            if account:
                await provider.disconnect()
            provider, account = await _sandbox_execution_provider(lookup, engine)
            container_id = await provider._ensure_container()
        if not account:
            await provider._background.stage_wrapper_for_sandbox()
        from blade_agent.host.sandbox.runner_spec import runner_sandbox_service_spec
        return {"container_id": container_id, "route": provider.runner_route,
                "sandbox_service_spec": runner_sandbox_service_spec(provider)}
    finally:
        if account:
            await provider.disconnect()


async def _sandbox_execution_provider(lookup: RunLookup, engine: Any):
    from blade_agent.host.sandbox.sandbox_service_provider import SandboxServiceProvider

    account = lookup.session_id == "user:" + lookup.user_id
    if account:
        await engine.ensure_user_home_async(lookup.user_id)
        provider = await asyncio.to_thread(
            engine._build_sandbox_service_provider, lookup.user_id
        )
    else:
        await asyncio.to_thread(_owned_session, engine, lookup)
        runtime = await asyncio.to_thread(
            engine._execution_runtime.runtime_for_session, lookup.session_id
        )
        provider = runtime.sandbox.provider
    if not isinstance(provider, SandboxServiceProvider):
        raise HTTPException(409, "本会话不使用 BSS 沙盒")
    return provider, account


class SandboxAssetsLookup(RunLookup):
    expected_grpc_endpoint: str
    expected_node_id: str = ""
    expected_generation: int = 0


@router.post("/publish-sandbox-assets")
async def publish_sandbox_assets(
    lookup: SandboxAssetsLookup,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, bool]:
    provider, account = await _sandbox_execution_provider(lookup, engine)
    try:
        actual = provider.runner_route
        if (actual.get("grpcEndpoint") != lookup.expected_grpc_endpoint
                or (lookup.expected_node_id and (actual.get("nodeId") != lookup.expected_node_id
                    or actual.get("generation") != lookup.expected_generation))):
            raise HTTPException(409, "沙盒归属已变化，请重试文件操作")
        await provider.publish_assets()
        return {"ok": True}
    finally:
        if account:
            await provider.disconnect()


async def get_credential(lookup: RunLookup, _service: Any = None, engine: Any = Depends(deps.get_engine)) -> dict[str, Any]:
    with runner_read_scope():
        value = await asyncio.to_thread(_read_get_credential, lookup, engine)
        return value


async def resolve_tool_env(lookup: ToolEnvLookup, _service: Any = None, engine: Any = Depends(deps.get_engine)) -> dict[str, Any]:
    with runner_read_scope():
        value = await asyncio.to_thread(_read_resolve_tool_env, lookup, engine)
        return value


class ModelSelection(RunLookup):
    model: str = Field(min_length=1)


@router.post("/select-model")
async def select_model(
    lookup: ModelSelection,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, str]:
    def select() -> dict[str, str]:
        _owned_session(engine, lookup)
        try:
            model = deps.validate_model_selection(lookup.model, lookup.user_id)
        except ValueError as error:
            raise HTTPException(422, str(error)) from error
        engine.update_session_model(lookup.session_id, model)
        return {"model": model}
    result = await run_sync_cancellation_safe(select)
    await deps.get_runner_redis().publish("runner:model-changed", lookup.session_id)
    return result


@router.post("/model-config")
async def model_config(
    lookup: RunLookup,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict[str, Any]:
    def resolve() -> dict[str, Any]:
        session = _owned_session(engine, lookup)
        input = lookup.input or ChatInput()
        config = engine.session_manager.get_session_config(lookup.session_id)
        selected = input.model_override or session.model or engine.runtime_services.config.default_model
        profile = resolve_user_model_profile(engine, selected, lookup.user_id)
        thinking = input.thinking_override if input.thinking_override is not None else config.enable_thinking
        profile = profile.with_request(LLMRequestConfig(enable_thinking=thinking, reasoning_level=input.reasoning_level_override))
        effective = lookup.model_copy(update={"input": input.model_copy(update={"model_override": selected})})
        return {"selection": profile.config_id or selected, "provider": _runner_provider(profile), "credential": _read_get_credential(effective, engine, profile)}
    return await asyncio.to_thread(resolve)


@router.post("/capabilities")
async def capabilities_for_run(
    lookup: RunLookup,
    _service: None = Depends(service_auth.require_service_auth),
    engine: Any = Depends(deps.get_engine),
) -> dict:
    from blade_agent.server.capabilities import get_user_capabilities
    await asyncio.to_thread(_owned_session, engine, lookup)
    return await get_user_capabilities(lookup.user_id)

"""Prod agents routes (initial version)."""

from __future__ import annotations

import asyncio
import contextlib
from dataclasses import asdict
import json
import os
import shlex
import time
from pathlib import Path
from typing import Any, cast

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel, Field

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.bridge import broadcast_session_created
from blade_agent.server.deps import (
    get_agent_biz_role_store,
    get_agent_platform_service,
    get_current_auth,
    get_current_user_id,
    get_engine,
    get_socketio_server,
)
from blade_agent.host.skills import canonical_to_disk
from blade_agent.host.solutions import SolutionNotFound
from blade_agent.host.solutions.constants import GENERAL_CHAT_SOLUTION_ID

router = APIRouter(prefix="/api/prod_agents", tags=["prod-agents"])
GENERAL_BLADEAI_AGENT_ID = "bladeai-general-assistant"
_WORKSPACE_REFERENCES_TTL_SECONDS = 300
_WORKSPACE_REFERENCES_CACHE_MAX = 128
_WORKSPACE_REFERENCES_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}


class PreviewUrl(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    url: str = Field(..., min_length=1, max_length=2000)


class CreateAgentBizRoleRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    icon: str = Field(default="", max_length=64)
    agent_id: str | None = None
    solution_id: str = Field(..., min_length=1, max_length=128)
    biz_role_id: str = Field(..., min_length=1, max_length=128)
    agent_template: str = Field(default="", max_length=200000)
    initial_mode: str | None = Field(default=None, max_length=64)
    skills: list[str] = Field(default_factory=list, max_length=200)
    skills_data: dict[str, str] = Field(default_factory=dict)
    init_script: str = Field(default="", max_length=200000)
    layout_type: str = Field(default="default", max_length=64)
    preview_urls: list[PreviewUrl] = Field(default_factory=list, max_length=200)
    runtime_provider: str = Field(default="", max_length=256)
    visibility: str = Field(default="workspace", max_length=32)
    instructions: str = Field(default="", max_length=200000)


class UpdateAgentBizRoleRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    icon: str = Field(default="", max_length=64)
    solution_id: str = Field(..., min_length=1, max_length=128)
    biz_role_id: str = Field(..., min_length=1, max_length=128)
    agent_template: str = Field(default="", max_length=200000)
    initial_mode: str | None = Field(default=None, max_length=64)
    skills: list[str] = Field(default_factory=list, max_length=200)
    skills_data: dict[str, str] = Field(default_factory=dict)
    init_script: str = Field(default="", max_length=200000)
    layout_type: str = Field(default="default", max_length=64)
    preview_urls: list[PreviewUrl] = Field(default_factory=list, max_length=200)
    runtime_provider: str = Field(default="", max_length=256)


def _normalize_skills(items: list[str]) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        skill = item.strip()
        if not skill or skill in seen:
            continue
        seen.add(skill)
        out.append(skill)
    return out


def _normalize_preview_urls(items: list[PreviewUrl]) -> list[dict[str, str]]:
    seen: set[tuple[str, str]] = set()
    out: list[dict[str, str]] = []
    for item in items:
        name = item.name.strip()
        url = item.url.strip()
        if not name or not url:
            continue
        key = (name, url)
        if key in seen:
            continue
        seen.add(key)
        out.append({"name": name, "url": url})
    return out


def _sync_builtin_solutions() -> None:
    engine = get_engine()
    payload: list[dict[str, Any]] = []
    for solution in engine.solution_registry.list_all():
        payload.append(
            {
                "solution_id": solution.id,
                "solution_name": solution.name,
                "layout_type": solution.layout_type,
                "initial_mode": solution.initial_mode,
                "role_ids": [role.id for role in solution.roles],
            }
        )
    get_agent_biz_role_store().sync_builtin_solutions(payload)


def _iter_skill_dirs(root: Path) -> list[Path]:
    if not root.is_dir():
        return []
    skill_dirs: list[Path] = []
    for candidate in sorted(
        root.rglob("SKILL.md"), key=lambda item: item.relative_to(root).as_posix()
    ):
        skill_dir = candidate.parent
        if "_common" in skill_dir.relative_to(root).parts:
            continue
        skill_dirs.append(skill_dir)
    return skill_dirs


def _read_builtin_agent_template(setup_dir: Path) -> str:
    prompt_path = setup_dir / "AGENTS.md.j2"
    if prompt_path.is_file():
        return prompt_path.read_text(encoding="utf-8")
    return ""


def _read_builtin_init_script(setup_dir: Path) -> str:
    init_path = setup_dir / "init" / "run.sh"
    if init_path.is_file():
        return init_path.read_text(encoding="utf-8")
    return ""


def _collect_embedded_skills(setup_dir: Path) -> tuple[list[str], dict[str, str]]:
    private_root = setup_dir / "skills"
    skill_ids: list[str] = []
    skill_payload: dict[str, str] = {}
    for skill_dir in _iter_skill_dirs(private_root):
        skill_id = skill_dir.relative_to(private_root).as_posix()
        skill_md = skill_dir / "SKILL.md"
        if not skill_md.is_file():
            continue
        content = skill_md.read_text(encoding="utf-8")
        skill_ids.append(skill_id)
        skill_payload[skill_id] = content
    return skill_ids, skill_payload


def _sync_builtin_prod_agents_for_user(user_id: str) -> int:
    _sync_builtin_solutions()
    store = get_agent_biz_role_store()
    engine = get_engine()
    existing = store.list_for_user(user_id)
    existing_keys = {(item.solution_id, item.biz_role_id) for item in existing}
    created = 0
    for solution in engine.solution_registry.list_all():
        roles = solution.roles or ()
        if roles:
            role_specs = [(role.id, role.name, role.setup_dir) for role in roles]
        else:
            role_specs = [("default", "默认角色", solution.source_dir)]
        for biz_role_id, role_name, setup_dir in role_specs:
            key = (solution.id, biz_role_id)
            if key in existing_keys:
                continue
            skill_ids, skills_data_raw = _collect_embedded_skills(setup_dir)
            store.create(
                user_id=user_id,
                name=f"{solution.name}-{role_name}",
                icon="briefcase",
                agent_id=None,
                solution_id=solution.id,
                biz_role_id=biz_role_id,
                agent_template=_read_builtin_agent_template(setup_dir),
                initial_mode=solution.initial_mode,
                skills=skill_ids,
                skills_data={},
                skills_data_raw=skills_data_raw,
                init_script=_read_builtin_init_script(setup_dir),
                layout_type=solution.layout_type,
                preview_urls=[],
                runtime_provider="bladeai",
                visibility="public",
                instructions="",
            )
            existing_keys.add(key)
            created += 1
    return created


@router.get("")
def list_prod_agents(
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _sync_builtin_prod_agents_for_user(auth.user_id)
    records = get_agent_biz_role_store().list_for_user(auth.user_id)
    payload = [asdict(record) for record in records]
    aligned = _align_with_agent_instances(payload)
    general_item = {
        "id": GENERAL_BLADEAI_AGENT_ID,
        "user_id": auth.user_id,
        "name": "bladeai通用助手",
        "icon": "sparkles",
        "agent_id": "",
        "solution_id": "",
        "biz_role_id": "",
        "agent_template": "",
        "initial_mode": "executing",
        "skills": [],
        "skills_data": {},
        "skills_data_raw": {},
        "init_script": "",
        "layout_type": "default",
        "preview_urls": [],
        "runtime_provider": "bladeai",
        "visibility": "public",
        "instructions": "",
        "instantiated": False,
        "instantiated_agent_id": None,
        "instantiated_at": None,
        "instantiate_error": None,
        "instantiated_agent": None,
        "immutable": True,
        "is_general_assistant": True,
    }
    try:
        agents = _as_items(
            get_agent_platform_service().run_command_json(
                ["agent", "list", "--output", "json"]
            )
        )
        for item in agents:
            runtime_id = str(
                item.get("runtime_id") or item.get("runtimeId") or ""
            ).strip()
            if not runtime_id:
                continue
            runtime = _as_items(
                get_agent_platform_service().run_command_json(
                    ["runtime", "list", "--output", "json"]
                )
            )
            matched_runtime = next(
                (rt for rt in runtime if str(rt.get("id") or "").strip() == runtime_id),
                None,
            )
            if matched_runtime is None or not _match_provider(
                matched_runtime, "bladeai"
            ):
                continue
            if str(item.get("name") or "").strip() != "bladeai":
                continue
            env = _extract_custom_env(item)
            if env:
                continue
            general_item["instantiated"] = True
            general_item["instantiated_agent_id"] = (
                str(item.get("id") or "").strip() or None
            )
            general_item["instantiated_agent"] = item
            break
    except HTTPException:
        pass
    return {"items": [general_item, *aligned]}


@router.get("/catalog/solutions")
def list_solution_catalog() -> dict[str, list[dict[str, Any]]]:
    _sync_builtin_solutions()
    engine = get_engine()
    items: list[dict[str, Any]] = []
    for solution in engine.solution_registry.list_all():
        items.append(
            {
                "id": solution.id,
                "name": solution.name,
                "layout_type": solution.layout_type,
                "initial_mode": solution.initial_mode,
                "roles": [
                    {
                        "id": role.id,
                        "name": role.name,
                        "description": getattr(role, "description", ""),
                    }
                    for role in solution.roles
                ],
            }
        )
    return {"items": items}


@router.get("/{record_id}/workspace-references")
def get_agent_workspace_references(
    record_id: str,
    refresh: bool = False,
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, Any]:
    cache_key = f"{auth.user_id}:{record_id}"
    if not refresh:
        cached = _workspace_ref_cache_get(cache_key)
        if cached is not None:
            return cached

    if record_id == GENERAL_BLADEAI_AGENT_ID:
        record = {
            "id": GENERAL_BLADEAI_AGENT_ID,
            "solution_id": "",
            "biz_role_id": "",
        }
    else:
        try:
            stored = get_agent_biz_role_store().get(record_id, user_id=auth.user_id)
        except KeyError as exc:
            raise HTTPException(404, f"prod agent not found: {record_id}") from exc
        record = asdict(stored)

    platform_service = get_agent_platform_service()
    system_token = _system_token()
    workspace_payload = platform_service.run_command_json(
        ["workspace", "list", "--output", "json"],
        user_token=system_token,
    )
    workspaces = _as_items(workspace_payload)
    refs: list[dict[str, Any]] = []
    for workspace in workspaces:
        workspace_id = _workspace_id(workspace)
        if not workspace_id:
            continue
        try:
            agents_payload = platform_service.run_command_json(
                ["agent", "list", "--workspace-id", workspace_id, "--output", "json"],
                user_token=system_token,
            )
        except HTTPException:
            continue
        agents = _as_items(agents_payload)
        if _is_agent_record_in_workspace(record, agents):
            refs.append(
                {
                    "id": workspace_id,
                    "name": _workspace_label(workspace),
                    "slug": workspace.get("slug"),
                }
            )
    payload = {"items": refs, "count": len(refs), "cached": False}
    _workspace_ref_cache_set(cache_key, payload)
    return payload


def _as_items(payload: Any) -> list[dict[str, Any]]:
    if isinstance(payload, list):
        return [item for item in payload if isinstance(item, dict)]
    if isinstance(payload, dict):
        items = payload.get("items", payload)
        if isinstance(items, list):
            return [item for item in items if isinstance(item, dict)]
    return []


def _system_token() -> str:
    token = os.environ.get("MULTICA_SYSTEM_TOKEN", "").strip()
    if not token:
        raise HTTPException(500, "MULTICA_SYSTEM_TOKEN is required")
    return token


def _workspace_ref_cache_get(cache_key: str) -> dict[str, Any] | None:
    cached = _WORKSPACE_REFERENCES_CACHE.get(cache_key)
    if cached is None:
        return None
    cached_at, payload = cached
    if time.monotonic() - cached_at > _WORKSPACE_REFERENCES_TTL_SECONDS:
        _WORKSPACE_REFERENCES_CACHE.pop(cache_key, None)
        return None
    return payload


def _workspace_ref_cache_set(cache_key: str, payload: dict[str, Any]) -> None:
    if len(_WORKSPACE_REFERENCES_CACHE) >= _WORKSPACE_REFERENCES_CACHE_MAX:
        oldest_key = min(
            _WORKSPACE_REFERENCES_CACHE,
            key=lambda key: _WORKSPACE_REFERENCES_CACHE[key][0],
        )
        _WORKSPACE_REFERENCES_CACHE.pop(oldest_key, None)
    _WORKSPACE_REFERENCES_CACHE[cache_key] = (time.monotonic(), payload)


def _workspace_label(workspace: dict[str, Any]) -> str:
    return (
        str(
            workspace.get("name") or workspace.get("slug") or workspace.get("id") or ""
        ).strip()
        or "未命名工作区"
    )


def _workspace_id(workspace: dict[str, Any]) -> str:
    return str(
        workspace.get("id")
        or workspace.get("workspace_id")
        or workspace.get("slug")
        or ""
    ).strip()


def _is_general_agent_instance(agent: dict[str, Any]) -> bool:
    return str(
        agent.get("name") or ""
    ).strip() == "bladeai" and not _extract_custom_env(agent)


def _is_agent_record_in_workspace(
    record: dict[str, Any], workspace_agents: list[dict[str, Any]]
) -> bool:
    if str(record.get("id") or "") == GENERAL_BLADEAI_AGENT_ID:
        return any(_is_general_agent_instance(agent) for agent in workspace_agents)
    solution_id = str(record.get("solution_id") or "").strip()
    biz_role_id = str(record.get("biz_role_id") or "").strip()
    if not solution_id or not biz_role_id:
        return False
    for agent in workspace_agents:
        env = _extract_custom_env(agent)
        if (
            env.get("BLADEAI_SOLUTION_ID") == solution_id
            and env.get("BLADEAI_BIZ_ROLE_ID") == biz_role_id
        ):
            return True
    return False


def _match_provider(runtime: dict[str, Any], provider_key: str) -> bool:
    key = provider_key.strip().lower()
    candidates = [
        runtime.get("provider"),
        runtime.get("provider_name"),
        runtime.get("name"),
    ]
    for item in candidates:
        if isinstance(item, str) and key in item.strip().lower():
            return True
    return False


def _resolve_runtime_id(provider_key: str) -> str:
    runtimes = _as_items(
        get_agent_platform_service().run_command_json(
            ["runtime", "list", "--output", "json"]
        )
    )
    runtime = next(
        (item for item in runtimes if _match_provider(item, provider_key)), None
    )
    if runtime is None:
        raise HTTPException(404, f"runtime provider not found: {provider_key}")
    runtime_id = str(runtime.get("id") or "").strip()
    if not runtime_id:
        raise HTTPException(404, f"runtime id not found for provider: {provider_key}")
    return runtime_id


def _extract_custom_env(agent: dict[str, Any]) -> dict[str, str]:
    raw = agent.get("custom_env") or agent.get("customEnv") or agent.get("env") or {}
    if isinstance(raw, dict):
        return {
            str(key).strip(): str(value).strip()
            for key, value in raw.items()
            if str(key).strip()
        }
    if isinstance(raw, list):
        out: dict[str, str] = {}
        for item in raw:
            if not isinstance(item, dict):
                continue
            key = str(item.get("key") or item.get("name") or "").strip()
            value = str(item.get("value") or "").strip()
            if key:
                out[key] = value
        return out
    return {}


def _align_with_agent_instances(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    if not items:
        return items
    try:
        agents = _as_items(
            get_agent_platform_service().run_command_json(
                ["agent", "list", "--output", "json"]
            )
        )
    except HTTPException:
        return items
    by_key: dict[tuple[str, str], dict[str, Any]] = {}
    for agent in agents:
        env = _extract_custom_env(agent)
        solution_id = env.get("BLADEAI_SOLUTION_ID", "").strip()
        biz_role_id = env.get("BLADEAI_BIZ_ROLE_ID", "").strip()
        if not solution_id or not biz_role_id:
            continue
        by_key[(solution_id, biz_role_id)] = agent

    aligned: list[dict[str, Any]] = []
    for item in items:
        solution_id = str(item.get("solution_id") or "").strip()
        biz_role_id = str(item.get("biz_role_id") or "").strip()
        matched = by_key.get((solution_id, biz_role_id))
        if matched is not None:
            item["instantiated"] = True
            item["instantiated_agent_id"] = str(matched.get("id") or "").strip() or None
            item["instantiated_agent"] = matched
            item["instantiate_error"] = None
        aligned.append(item)
    return aligned


def _tail_text(text: str, limit: int = 2000) -> str:
    if len(text) <= limit:
        return text
    return text[-limit:]


def _write_session_skill(skill_root: Path, skill_id: str, content: str) -> None:
    canonical = canonical_to_disk(skill_id.strip())
    if not canonical:
        return
    target_dir = skill_root / canonical
    target_dir.mkdir(parents=True, exist_ok=True)
    (target_dir / "SKILL.md").write_text(content.strip() + "\n", encoding="utf-8")
    (target_dir / "skill-id").write_text(skill_id.strip() + "\n", encoding="utf-8")


def _materialize_prod_agent_skills(
    *,
    engine: Any,
    session_id: str,
    record: Any,
) -> None:
    skill_root = engine._session_manager.skill_root(session_id)
    skill_root.mkdir(parents=True, exist_ok=True)
    embedded = (
        record.skills_data_raw if isinstance(record.skills_data_raw, dict) else {}
    )
    for skill_id, content in embedded.items():
        text = str(content or "").strip()
        if not skill_id or not text:
            continue
        _write_session_skill(skill_root, str(skill_id), text)
    for skill_id in record.skills or []:
        skill_name = str(skill_id).strip()
        if not skill_name or skill_name in embedded:
            continue
        try:
            payload = engine.get_skill(skill_name)
        except Exception:
            payload = None
        if not isinstance(payload, dict):
            continue
        content = str(payload.get("content") or "").strip()
        if not content:
            continue
        _write_session_skill(skill_root, skill_name, content)
    engine.skill_registry.invalidate_session_skills(skill_root)


async def _run_prod_agent_init_script(
    *,
    engine: Any,
    session_id: str,
    init_script: str,
) -> None:
    script = init_script.strip()
    if not script:
        return
    runtime = getattr(engine, "_execution_runtime", None)
    if runtime is None:
        raise HTTPException(500, "execution runtime unavailable")
    workspace = engine._session_manager.user_workspace(session_id)
    activate = getattr(runtime, "activate_session", None)
    ctx = (
        cast(contextlib.AbstractContextManager[Any], activate(session_id))
        if callable(activate)
        else contextlib.nullcontext()
    )
    with ctx:
        result = await runtime.run_command(
            f"bash -lc {shlex.quote(script)}",
            cwd=str(workspace),
            env={
                "WORKSPACE_DIR": ".",
                "SOLUTION_DIR": ".",
            },
            timeout=120,
        )
    if result.exit_code == 0 and not result.timed_out:
        return
    output = _tail_text(result.output or "")
    if result.timed_out:
        raise HTTPException(422, f"初始化脚本执行超时。输出：{output}")
    raise HTTPException(
        422, f"初始化脚本执行失败（exit_code={result.exit_code}）。输出：{output}"
    )


def _run_prod_agent_init_script_sync(
    *,
    engine: Any,
    session_id: str,
    init_script: str,
) -> None:
    coro = _run_prod_agent_init_script(
        engine=engine, session_id=session_id, init_script=init_script
    )
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        asyncio.run(coro)
        return

    import threading

    error: BaseException | None = None

    def _runner() -> None:
        nonlocal error
        try:
            asyncio.run(coro)
        except BaseException as exc:
            error = exc

    thread = threading.Thread(target=_runner, daemon=True)
    thread.start()
    thread.join()
    if error is not None:
        raise error


def _apply_initial_mode_for_prod_agent(
    *,
    engine: Any,
    session_id: str,
    initial_mode: str | None,
) -> None:
    target = str(initial_mode or "").strip()
    if not target or target == "executing":
        return

    async def _switch() -> None:
        await engine.switch_mode(session_id, target)

    try:
        asyncio.get_running_loop()
    except RuntimeError:
        asyncio.run(_switch())
        return

    import threading

    error: BaseException | None = None

    def _runner() -> None:
        nonlocal error
        try:
            asyncio.run(_switch())
        except BaseException as exc:
            error = exc

    thread = threading.Thread(target=_runner, daemon=True)
    thread.start()
    thread.join()
    if error is not None:
        raise error


@router.get("/{provider_key}")
def get_prod_agent(
    provider_key: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    if provider_key == GENERAL_BLADEAI_AGENT_ID:
        raise HTTPException(404, "general assistant has no detail panel")
    # 兼容旧逻辑：abr_ 走本地模板记录查询
    if provider_key.startswith("abr_"):
        try:
            record = get_agent_biz_role_store().get(provider_key, user_id=auth.user_id)
        except KeyError as exc:
            raise HTTPException(404, f"prod agent not found: {provider_key}") from exc
        return asdict(record)

    runtimes = _as_items(
        get_agent_platform_service().run_command_json(
            ["runtime", "list", "--output", "json"]
        )
    )
    runtime = next(
        (item for item in runtimes if _match_provider(item, provider_key)), None
    )
    if runtime is None:
        raise HTTPException(404, f"runtime provider not found: {provider_key}")
    runtime_id = str(runtime.get("id") or "").strip()
    if not runtime_id:
        raise HTTPException(404, f"runtime id not found for provider: {provider_key}")

    agents = _as_items(
        get_agent_platform_service().run_command_json(
            ["agent", "list", "--include-archived", "--output", "json"]
        )
    )
    matched_agents = [
        item
        for item in agents
        if str(item.get("runtime_id") or item.get("runtimeId") or "").strip()
        == runtime_id
    ]
    if not matched_agents:
        raise HTTPException(404, f"agent not found for provider: {provider_key}")
    return {
        "provider": provider_key,
        "runtime": runtime,
        "agent": matched_agents[0],
    }


@router.post("")
def create_prod_agent(
    body: CreateAgentBizRoleRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _sync_builtin_solutions()
    engine = get_engine()
    registry_token = auth.token or None
    normalized_skills = _normalize_skills(body.skills)
    synced_skills_data: dict[str, Any] = {}
    for skill_id in normalized_skills:
        try:
            skill = engine.get_skill(skill_id, registry_token=registry_token)
        except Exception:
            skill = None
        if not skill:
            continue
        synced_skills_data[skill_id] = {
            "name": skill.get("name"),
            "description": skill.get("description"),
            "preview_urls": skill.get("preview_urls")
            or skill.get("previewUrls")
            or skill.get("urls")
            or [],
        }
    record = get_agent_biz_role_store().create(
        user_id=auth.user_id,
        name=body.name.strip(),
        icon=body.icon.strip(),
        agent_id=body.agent_id,
        solution_id=body.solution_id.strip(),
        biz_role_id=body.biz_role_id.strip(),
        agent_template=body.agent_template.strip(),
        initial_mode=body.initial_mode.strip()
        if isinstance(body.initial_mode, str)
        else None,
        skills=normalized_skills,
        skills_data=synced_skills_data,
        skills_data_raw={str(k): str(v) for k, v in body.skills_data.items()},
        init_script=body.init_script.strip(),
        layout_type=body.layout_type.strip() or "default",
        preview_urls=_normalize_preview_urls(body.preview_urls),
        runtime_provider=body.runtime_provider.strip().lower(),
        visibility="workspace",
        instructions=body.instructions.strip(),
    )
    instantiate_error: str | None = None
    instantiated_agent_id: str | None = None
    try:
        runtime_id = _resolve_runtime_id(body.runtime_provider.strip())
        args = [
            "agent",
            "create",
            "--name",
            body.name.strip(),
            "--runtime-id",
            runtime_id,
            "--visibility",
            "workspace",
            "--max-concurrent-tasks",
            "3",
            "--custom-env",
            json.dumps(
                {
                    "BLADEAI_BIZ_ROLE_ID": body.biz_role_id.strip(),
                    "BLADEAI_SOLUTION_ID": body.solution_id.strip(),
                },
                ensure_ascii=False,
            ),
            "--output",
            "json",
        ]
        payload = get_agent_platform_service().run_command_json(args)
        if isinstance(payload, dict):
            instantiated_agent_id = str(payload.get("id") or "").strip() or None
    except HTTPException as exc:
        instantiate_error = str(exc.detail)

    updated = get_agent_biz_role_store().set_instantiation_result(
        record.id,
        user_id=auth.user_id,
        instantiated=bool(instantiated_agent_id),
        instantiated_agent_id=instantiated_agent_id,
        instantiate_error=instantiate_error,
    )
    result = asdict(updated)
    if instantiate_error:
        result["create_warning"] = (
            "模板数据已保存，但实例化失败，可稍后在列表中重试实例化。"
        )
    return result


@router.post("/{record_id}/instantiate")
def instantiate_prod_agent(
    record_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    if record_id == GENERAL_BLADEAI_AGENT_ID:
        instantiate_error: str | None = None
        instantiated_agent_id: str | None = None
        try:
            runtime_id = _resolve_runtime_id("bladeai")
            payload = get_agent_platform_service().run_command_json(
                [
                    "agent",
                    "create",
                    "--name",
                    "bladeai",
                    "--runtime-id",
                    runtime_id,
                    "--visibility",
                    "workspace",
                    "--max-concurrent-tasks",
                    "3",
                    "--output",
                    "json",
                ]
            )
            if isinstance(payload, dict):
                instantiated_agent_id = str(payload.get("id") or "").strip() or None
        except HTTPException as exc:
            instantiate_error = str(exc.detail)
        if instantiate_error:
            return {"ok": False, "message": instantiate_error}
        return {
            "id": GENERAL_BLADEAI_AGENT_ID,
            "name": "bladeai通用助手",
            "runtime_provider": "bladeai",
            "instantiated": True,
            "instantiated_agent_id": instantiated_agent_id,
            "ok": True,
        }

    try:
        record = get_agent_biz_role_store().get(record_id, user_id=auth.user_id)
    except KeyError as exc:
        raise HTTPException(404, f"prod agent not found: {record_id}") from exc

    instantiate_error: str | None = None
    instantiated_agent_id: str | None = None
    try:
        runtime_id = _resolve_runtime_id(record.runtime_provider)
        args = [
            "agent",
            "create",
            "--name",
            record.name,
            "--runtime-id",
            runtime_id,
            "--visibility",
            "workspace",
            "--max-concurrent-tasks",
            "3",
            "--custom-env",
            json.dumps(
                {
                    "BLADEAI_BIZ_ROLE_ID": record.biz_role_id,
                    "BLADEAI_SOLUTION_ID": record.solution_id,
                },
                ensure_ascii=False,
            ),
            "--output",
            "json",
        ]
        payload = get_agent_platform_service().run_command_json(args)
        if isinstance(payload, dict):
            instantiated_agent_id = str(payload.get("id") or "").strip() or None
    except HTTPException as exc:
        instantiate_error = str(exc.detail)

    updated = get_agent_biz_role_store().set_instantiation_result(
        record.id,
        user_id=auth.user_id,
        instantiated=bool(instantiated_agent_id),
        instantiated_agent_id=instantiated_agent_id,
        instantiate_error=instantiate_error,
    )
    result = asdict(updated)
    if instantiate_error:
        result["ok"] = False
        result["message"] = instantiate_error
    else:
        result["ok"] = True
    return result


@router.patch("/{record_id}")
def update_prod_agent(
    record_id: str,
    body: UpdateAgentBizRoleRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    if record_id == GENERAL_BLADEAI_AGENT_ID:
        raise HTTPException(422, "bladeai通用助手不支持编辑")
    engine = get_engine()
    registry_token = auth.token or None
    normalized_skills = _normalize_skills(body.skills)
    synced_skills_data: dict[str, Any] = {}
    for skill_id in normalized_skills:
        try:
            skill = engine.get_skill(skill_id, registry_token=registry_token)
        except Exception:
            skill = None
        if not skill:
            continue
        synced_skills_data[skill_id] = {
            "name": skill.get("name"),
            "description": skill.get("description"),
            "preview_urls": skill.get("preview_urls")
            or skill.get("previewUrls")
            or skill.get("urls")
            or [],
        }
    try:
        record = get_agent_biz_role_store().update(
            record_id,
            user_id=auth.user_id,
            name=body.name.strip(),
            icon=body.icon.strip(),
            solution_id=body.solution_id.strip(),
            biz_role_id=body.biz_role_id.strip(),
            agent_template=body.agent_template.strip(),
            initial_mode=body.initial_mode.strip()
            if isinstance(body.initial_mode, str)
            else None,
            skills=normalized_skills,
            skills_data=synced_skills_data,
            skills_data_raw={str(k): str(v) for k, v in body.skills_data.items()},
            init_script=body.init_script.strip(),
            layout_type=body.layout_type.strip() or "default",
            preview_urls=_normalize_preview_urls(body.preview_urls),
            runtime_provider=body.runtime_provider.strip().lower(),
        )
    except KeyError as exc:
        raise HTTPException(404, f"prod agent not found: {record_id}") from exc
    return asdict(record)


@router.delete("/{record_id}")
def delete_prod_agent(
    record_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, Any]:
    if record_id == GENERAL_BLADEAI_AGENT_ID:
        raise HTTPException(422, "bladeai通用助手不支持删除")
    try:
        record = get_agent_biz_role_store().get(record_id, user_id=auth.user_id)
    except KeyError as exc:
        raise HTTPException(404, f"prod agent not found: {record_id}") from exc

    archive_error: str | None = None
    if record.instantiated_agent_id:
        try:
            get_agent_platform_service().run_command_json(
                ["agent", "archive", record.instantiated_agent_id, "--output", "json"]
            )
        except HTTPException as exc:
            archive_error = str(exc.detail)

    if archive_error:
        raise HTTPException(422, f"归档失败: {archive_error}")

    get_agent_biz_role_store().delete(record_id, user_id=auth.user_id)
    return {"ok": True}


@router.post("/{record_id}/start-session")
def start_prod_agent_session(
    record_id: str,
    background_tasks: BackgroundTasks,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, Any]:
    if record_id == GENERAL_BLADEAI_AGENT_ID:
        raise HTTPException(422, "bladeai通用助手不支持从此处发起会话")
    engine = get_engine()
    try:
        record = get_agent_biz_role_store().get(record_id, user_id=user_id)
    except KeyError as exc:
        raise HTTPException(404, f"prod agent not found: {record_id}") from exc

    intent = record.name.strip() or "智能体会话"
    solution_id = record.solution_id.strip()
    biz_role_id = record.biz_role_id.strip() or None

    create_kwargs: dict[str, Any] = {"user_id": user_id}
    route_solution_id = solution_id or "prod_agent"
    if solution_id:
        try:
            _ = engine.solution_registry.get(solution_id)
            create_kwargs["solution_id"] = solution_id
            if biz_role_id:
                create_kwargs["biz_role_id"] = biz_role_id
        except SolutionNotFound:
            # 旁路：solution 不在本地目录时，回落到 general_chat Solution，
            # 仍使用 prod_agent 数据发起会话。
            create_kwargs["solution_id"] = GENERAL_CHAT_SOLUTION_ID
    else:
        create_kwargs["solution_id"] = GENERAL_CHAT_SOLUTION_ID

    session_id = engine.create_session(intent, **create_kwargs)
    _materialize_prod_agent_skills(
        engine=engine,
        session_id=session_id,
        record=record,
    )
    template_source = record.agent_template.strip()
    if template_source:
        snapshot_biz_role_id = record.biz_role_id.strip() or "default"
        engine._session_manager.write_session_setup_snapshot(
            session_id,
            {
                "version": 1,
                "solution_id": route_solution_id,
                "biz_role_id": snapshot_biz_role_id,
                "biz_role_name": snapshot_biz_role_id,
                "role_setup_dir": str(
                    engine._session_manager.user_workspace(session_id)
                ),
                "prompt_source": template_source,
                "virtual_solution": True,
            },
        )
    _run_prod_agent_init_script_sync(
        engine=engine,
        session_id=session_id,
        init_script=record.init_script,
    )
    _apply_initial_mode_for_prod_agent(
        engine=engine,
        session_id=session_id,
        initial_mode=record.initial_mode,
    )
    background_tasks.add_task(
        broadcast_session_created,
        get_socketio_server(),
        user_id,
        session_id,
    )
    return {"session_id": session_id, "route_solution_id": route_solution_id}

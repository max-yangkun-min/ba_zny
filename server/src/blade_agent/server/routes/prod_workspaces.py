"""Prod workspaces routes."""

from __future__ import annotations

import json
import os
import re
import time
from typing import Any

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request
import httpx
from pydantic import BaseModel, Field

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import (
    get_agent_biz_role_store,
    get_agent_platform_service,
    get_current_auth,
    get_workspace_assistant_session_store,
)

router = APIRouter(prefix="/api/prod_workspaces", tags=["prod-workspaces"])

try:
    from pypinyin import Style, lazy_pinyin
except Exception:  # pragma: no cover - optional dependency
    Style = None
    lazy_pinyin = None


class WorkspaceCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    description: str | None = Field(default=None, max_length=1000)
    member_user_ids: list[str] = Field(default_factory=list)
    agent_ids: list[str] = Field(default_factory=list)


class WorkspaceUpdateRequest(BaseModel):
    name: str | None = Field(default=None, max_length=128)
    description: str | None = Field(default=None, max_length=1000)


class WorkspaceMemberAddRequest(BaseModel):
    user_id: str = Field(min_length=1)
    role: str = "member"


class WorkspaceAgentConnectRequest(BaseModel):
    agent_id: str = Field(min_length=1)


class WorkspaceIssueCreateRequest(BaseModel):
    title: str = Field(min_length=1)
    description: str | None = None
    priority: str | None = None
    status: str | None = None
    assignee: str | None = None
    assignee_type: str | None = None
    assignee_id: str | None = None
    project: str | None = None


class WorkspaceAssistantSessionUpsertRequest(BaseModel):
    biz_role_id: str = Field(min_length=1, max_length=128)
    session_id: str = Field(min_length=1, max_length=128)


_ISSUE_PRIORITY_SET = {"urgent", "high", "medium", "low", "none"}
_ISSUE_STATUS_SET = {"backlog", "todo", "in_progress", "in_review", "done", "blocked", "cancelled"}
_ISSUE_ASSIGNEE_TYPE_SET = {"member", "agent", "squad"}
_WORKSPACE_USER_TOKEN_CACHE: dict[tuple[str, str], str] = {}
_WORKSPACE_MEMBER_ROLE_SET = {"owner", "admin", "member"}
_GENERAL_BLADEAI_AGENT_ID = "bladeai-general-assistant"
_WORKSPACE_POST_CREATE_SETUP_TIMEOUT_SECONDS = 10.0


def _extract_list_payload(payload: Any, *candidate_keys: str) -> list[dict[str, Any]]:
    if isinstance(payload, list):
        return [item for item in payload if isinstance(item, dict)]
    if not isinstance(payload, dict):
        return []
    for key in candidate_keys:
        value = payload.get(key)
        if isinstance(value, list):
            return [item for item in value if isinstance(item, dict)]
    fallback = payload.get("items", payload)
    if isinstance(fallback, list):
        return [item for item in fallback if isinstance(item, dict)]
    return []


def _multica_server_base_url() -> str:
    return os.environ.get("MULTICA_SERVER_URL", "").strip().rstrip("/")


def _multica_system_token() -> str:
    token = os.environ.get("MULTICA_SYSTEM_TOKEN", "").strip()
    if not token:
        raise HTTPException(500, "MULTICA_SYSTEM_TOKEN is required")
    return token


def _multica_api_json(
    *,
    user_token: str,
    method: str,
    path: str,
    params: dict[str, Any] | None = None,
    json_body: Any | None = None,
) -> Any:
    base_url = _multica_server_base_url()
    if not base_url:
        raise HTTPException(500, "MULTICA_SERVER_URL is required")
    with httpx.Client(timeout=30.0) as client:
        response = client.request(
            method,
            f"{base_url}{path}",
            headers={
                "Authorization": f"Bearer {user_token}",
                "Content-Type": "application/json",
            },
            params=params,
            json=json_body,
        )
    if response.status_code >= 400:
        detail = response.text.strip() or f"multica api failed ({response.status_code})"
        raise HTTPException(response.status_code, detail)
    if not response.content:
        return {}
    try:
        return response.json()
    except ValueError as exc:
        raise HTTPException(502, f"multica api returned invalid JSON: {response.text[:400]}") from exc


def _multica_system_api_json(
    *,
    method: str,
    path: str,
    json_body: Any | None = None,
) -> Any:
    return _multica_api_json(
        user_token=_multica_system_token(),
        method=method,
        path=path,
        json_body=json_body,
    )


def _forward_query_params(request: Request, *, workspace_id: str) -> dict[str, Any]:
    params: dict[str, Any] = {}
    for key, value in request.query_params.multi_items():
        if key in {"email", "user"}:
            continue
        if key in params:
            current = params[key]
            if isinstance(current, list):
                current.append(value)
            else:
                params[key] = [current, value]
        else:
            params[key] = value
    params.setdefault("workspace_id", workspace_id)
    return params


def _workspace_slug_from_name(name: str) -> str:
    text = name.strip()
    if lazy_pinyin is not None and Style is not None:
        pinyin_parts = lazy_pinyin(text, style=Style.NORMAL)
        ascii_text = "_".join(part.strip().lower() for part in pinyin_parts if part.strip())
    else:
        ascii_text = text.lower()
    slug = re.sub(r"[^a-z0-9]+", "-", ascii_text).strip("-")
    slug = re.sub(r"-+", "-", slug)
    return slug or "workspace"


def _ensure_unique_workspace_slug(base_slug: str, user_token: str) -> str:
    platform_service = get_agent_platform_service()
    payload = platform_service.run_command_json(
        ["workspace", "list", "--output", "json"],
        user_token=user_token,
    )
    items = _extract_list_payload(payload, "workspaces", "data", "results")
    existing: set[str] = set()
    for item in items:
        slug = str(item.get("slug") or "").strip().lower()
        if slug:
            existing.add(slug)
    candidate = base_slug.strip().lower() or "workspace"
    if candidate not in existing:
        return candidate
    index = 1
    while True:
        next_slug = f"{candidate}-{index}"
        if next_slug not in existing:
            return next_slug
        index += 1


def _resolve_user_token_from_auth(auth: AuthenticatedUser) -> str:
    return _resolve_multica_user_from_auth(auth).token


def _resolve_multica_user_from_auth(auth: AuthenticatedUser):
    email = ""
    if isinstance(auth.claims, dict):
        email = str(auth.claims.get("email") or "").strip().lower()
    platform_service = get_agent_platform_service()
    record, _changed = platform_service.ensure_user_token_with_validation(
        user_id=auth.user_id,
        email=email or None,
        name=auth.username,
        validate_interval_seconds=1800,
    )
    return record


def _prod_users_by_sub() -> dict[str, dict[str, Any]]:
    from blade_agent.server.routes.prod_users import _read_mock_users

    return {str(item.get("sub") or "").strip(): item for item in _read_mock_users()}


def _resolve_multica_user_from_prod_user(user: dict[str, Any]):
    email = str(user.get("email") or "").strip().lower()
    name = str(user.get("name") or user.get("preferred_username") or email).strip()
    if not email:
        raise HTTPException(422, "selected user is missing email")
    platform_service = get_agent_platform_service()
    record, _changed = platform_service.ensure_user_token_with_validation(
        email=email,
        name=name or email,
        validate_interval_seconds=1800,
    )
    return record


def _is_system_prod_user(user: dict[str, Any]) -> bool:
    values = [
        str(user.get("sub") or "").strip().lower(),
        str(user.get("name") or "").strip().lower(),
        str(user.get("preferred_username") or "").strip().lower(),
        str(user.get("email") or "").strip().lower(),
    ]
    return any(value in {"system", "system@bladeai.com"} for value in values)


def _is_current_auth_prod_user(user: dict[str, Any], auth: AuthenticatedUser) -> bool:
    auth_values = {
        str(auth.user_id or "").strip().lower(),
        str(auth.username or "").strip().lower(),
    }
    if isinstance(auth.claims, dict):
        auth_values.update(
            str(auth.claims.get(key) or "").strip().lower() for key in ("sub", "email", "name", "preferred_username")
        )
    auth_values.discard("")
    user_values = [
        str(user.get("sub") or "").strip().lower(),
        str(user.get("name") or "").strip().lower(),
        str(user.get("preferred_username") or "").strip().lower(),
        str(user.get("email") or "").strip().lower(),
    ]
    return any(value in auth_values for value in user_values if value)


def _selected_workspace_member_users(member_user_ids: list[str]) -> list[dict[str, Any]]:
    if not member_user_ids:
        return []
    users_by_sub = _prod_users_by_sub()
    selected: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw_id in member_user_ids:
        user_id = str(raw_id or "").strip()
        if not user_id or user_id in seen:
            continue
        seen.add(user_id)
        user = users_by_sub.get(user_id)
        if user is None:
            raise HTTPException(422, f"selected user not found: {user_id}")
        selected.append(user)
    return selected


def _add_workspace_member_with_system_token(
    *,
    workspace_id: str,
    user_id: str,
    role: str,
) -> Any:
    normalized_role = role.strip().lower()
    if normalized_role not in _WORKSPACE_MEMBER_ROLE_SET:
        raise HTTPException(422, f"invalid workspace member role: {role}")
    return _multica_system_api_json(
        method="POST",
        path=f"/api/system/workspaces/{workspace_id}/members",
        json_body={
            "user_id": user_id,
            "role": normalized_role,
        },
    )


def _selected_workspace_agent_ids(agent_ids: list[str]) -> list[str]:
    selected: list[str] = []
    seen: set[str] = set()
    for raw_id in agent_ids:
        agent_id = str(raw_id or "").strip()
        if not agent_id or agent_id in seen:
            continue
        seen.add(agent_id)
        selected.append(agent_id)
    return selected


def _runtime_id_for_provider(provider_key: str, *, user_token: str, workspace_id: str) -> str:
    del user_token
    return _runtime_id_from_list(
        provider_key,
        _workspace_runtimes(workspace_id=workspace_id),
    )


def _runtime_id_from_list(provider_key: str, runtimes: list[dict[str, Any]]) -> str:
    normalized_provider = provider_key.strip().lower()
    runtime = next(
        (
            item for item in runtimes
            if any(
                str(item.get(key) or "").strip().lower() == normalized_provider for key in (
                    "provider",
                    "provider_name",
                    "providerName",
                    "provider_key",
                    "providerKey",
                    "runtime_provider",
                    "runtimeProvider",
                )
            )
        ),
        None,
    )
    print(
        "[prod_workspaces] runtime match",
        {
            "provider": provider_key,
            "runtime_count": len(runtimes),
            "matched_runtime": runtime,
        },
        flush=True,
    )
    if runtime is not None:
        runtime_id = str(runtime.get("id") or "").strip()
        if not runtime_id:
            raise HTTPException(404, f"runtime id not found for provider: {provider_key}")
        return runtime_id
    available = ", ".join(
        str(item.get("name") or item.get("display_name") or item.get("slug") or item.get("id") or "").strip()
        for item in runtimes[:10]
    )
    suffix = f"; available runtimes: {available}" if available else ""
    raise HTTPException(404, f"runtime provider not found: {provider_key}{suffix}")


def _workspace_runtimes(*, workspace_id: str, deadline: float | None = None) -> list[dict[str, Any]]:
    last_error: HTTPException | None = None
    runtimes: list[dict[str, Any]] = []
    for attempt in range(20):
        if deadline is not None and time.monotonic() >= deadline:
            break
        try:
            payload = _multica_api_json(
                user_token=_multica_system_token(),
                method="GET",
                path="/api/runtimes",
                params={"workspace_id": workspace_id},
            )
            print(
                "[prod_workspaces] runtime list response",
                {
                    "workspace_id": workspace_id,
                    "attempt": attempt + 1,
                    "payload": payload,
                },
                flush=True,
            )
            runtimes = _extract_list_payload(payload, "items", "data", "runtimes", "results")
            print(
                "[prod_workspaces] parsed runtimes",
                {
                    "workspace_id": workspace_id,
                    "attempt": attempt + 1,
                    "runtime_count": len(runtimes),
                    "providers": [runtime.get("provider") for runtime in runtimes],
                },
                flush=True,
            )
            if runtimes:
                return runtimes
        except HTTPException as exc:
            print(
                "[prod_workspaces] runtime list error",
                {
                    "workspace_id": workspace_id,
                    "attempt": attempt + 1,
                    "detail": str(exc.detail),
                },
                flush=True,
            )
            last_error = exc
            runtimes = []
        if attempt < 19:
            sleep_seconds = 1.0
            if deadline is not None:
                sleep_seconds = max(0.0, min(sleep_seconds, deadline - time.monotonic()))
            if sleep_seconds <= 0:
                break
            time.sleep(sleep_seconds)
    if last_error is not None and not runtimes:
        raise last_error
    return runtimes


def _workspace_setup_time_left(deadline: float) -> float:
    return max(0.0, deadline - time.monotonic())


def _ensure_workspace_setup_time(deadline: float) -> None:
    if _workspace_setup_time_left(deadline) <= 0:
        raise TimeoutError("workspace post-create setup exceeded 10 seconds")


def _finish_workspace_post_create_setup(
    *,
    workspace_identifier: str,
    owner_user_id: str,
    member_user_ids: list[str],
    agent_ids: list[str],
    auth: AuthenticatedUser,
    system_token: str,
) -> None:
    deadline = time.monotonic() + _WORKSPACE_POST_CREATE_SETUP_TIMEOUT_SECONDS
    errors: list[str] = []
    try:
        _ensure_workspace_setup_time(deadline)
        _add_workspace_member_with_system_token(
            workspace_id=workspace_identifier,
            user_id=owner_user_id,
            role="owner",
        )
        print(
            "[prod_workspaces] owner member added",
            {
                "workspace_id": workspace_identifier,
                "user_id": owner_user_id,
                "role": "owner",
            },
            flush=True,
        )
        for member in _selected_workspace_member_users(member_user_ids):
            _ensure_workspace_setup_time(deadline)
            if _is_system_prod_user(member) or _is_current_auth_prod_user(member, auth):
                continue
            record = _resolve_multica_user_from_prod_user(member)
            if str(record.user_id) == owner_user_id:
                continue
            _ensure_workspace_setup_time(deadline)
            _add_workspace_member_with_system_token(
                workspace_id=workspace_identifier,
                user_id=record.user_id,
                role="member",
            )
            print(
                "[prod_workspaces] member added",
                {
                    "workspace_id": workspace_identifier,
                    "user_id": record.user_id,
                    "role": "member",
                },
                flush=True,
            )

        selected_agent_ids = _selected_workspace_agent_ids(agent_ids)
        print(
            "[prod_workspaces] selected agents",
            {
                "workspace_id": workspace_identifier,
                "agent_ids": selected_agent_ids,
            },
            flush=True,
        )
        if not selected_agent_ids:
            return
        _ensure_workspace_setup_time(deadline)
        workspace_runtimes = _workspace_runtimes(workspace_id=workspace_identifier, deadline=deadline)
        for agent_id in selected_agent_ids:
            try:
                _ensure_workspace_setup_time(deadline)
                _add_workspace_agent_with_token(
                    workspace_id=workspace_identifier,
                    agent_record_id=agent_id,
                    user_token=system_token,
                    owner_user_id=auth.user_id,
                    runtimes=workspace_runtimes,
                )
            except (HTTPException, TimeoutError) as exc:
                detail = str(exc.detail) if isinstance(exc, HTTPException) else str(exc)
                print(
                    "[prod_workspaces] connect agent failed",
                    {
                        "workspace_id": workspace_identifier,
                        "agent_id": agent_id,
                        "detail": detail,
                    },
                    flush=True,
                )
                errors.append(detail)
    except (HTTPException, TimeoutError) as exc:
        detail = str(exc.detail) if isinstance(exc, HTTPException) else str(exc)
        errors.append(detail)
    if errors:
        print(
            "[prod_workspaces] post-create setup completed with errors",
            {
                "workspace_id": workspace_identifier,
                "errors": errors,
            },
            flush=True,
        )


def _agent_custom_env(agent: dict[str, Any]) -> dict[str, str]:
    raw = agent.get("custom_env") or agent.get("customEnv") or agent.get("env") or {}
    if isinstance(raw, dict):
        return {str(key).strip(): str(value).strip() for key, value in raw.items() if str(key).strip()}
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            return {}
        if isinstance(parsed, dict):
            return {str(key).strip(): str(value).strip() for key, value in parsed.items() if str(key).strip()}
    return {}


def _workspace_agent_name(agent: dict[str, Any]) -> str:
    return str(agent.get("name") or agent.get("display_name") or agent.get("displayName") or "").strip()


def _is_archived_workspace_agent(agent: dict[str, Any]) -> bool:
    status = str(agent.get("status") or agent.get("state") or "").strip().lower()
    return bool(
        agent.get("archived")
        or agent.get("is_archived")
        or agent.get("archived_at")
        or agent.get("archivedAt")
        or status == "archived"
    )


def _matches_workspace_agent(
    agent: dict[str, Any],
    *,
    name: str,
    agent_record_id: str,
    solution_id: str,
    biz_role_id: str,
) -> bool:
    if _workspace_agent_name(agent) != name:
        return False
    env = _agent_custom_env(agent)
    if agent_record_id == _GENERAL_BLADEAI_AGENT_ID:
        return not env
    if env.get("BLADEAI_SOLUTION_ID") == solution_id and env.get("BLADEAI_BIZ_ROLE_ID") == biz_role_id:
        return True
    return True


def _add_workspace_agent_with_token(
    *,
    workspace_id: str,
    agent_record_id: str,
    user_token: str,
    owner_user_id: str,
    runtimes: list[dict[str, Any]] | None = None,
) -> Any:
    platform_service = get_agent_platform_service()
    if agent_record_id == _GENERAL_BLADEAI_AGENT_ID:
        name = "bladeai"
        runtime_provider = "bladeai"
        solution_id = ""
        biz_role_id = ""
        instructions = ""
        custom_env: dict[str, str] = {}
    else:
        try:
            record = get_agent_biz_role_store().get(agent_record_id, user_id=owner_user_id)
        except KeyError as exc:
            raise HTTPException(404, f"prod agent not found: {agent_record_id}") from exc
        solution_id = record.solution_id.strip()
        biz_role_id = record.biz_role_id.strip()
        if not solution_id or not biz_role_id:
            raise HTTPException(422, "selected agent is missing solution or biz role")
        name = record.name
        runtime_provider = record.runtime_provider
        instructions = record.instructions.strip()
        custom_env = {
            "BLADEAI_BIZ_ROLE_ID": biz_role_id,
            "BLADEAI_SOLUTION_ID": solution_id,
        }
    print(
        "[prod_workspaces] connect agent input",
        {
            "workspace_id": workspace_id,
            "agent_record_id": agent_record_id,
            "name": name,
            "runtime_provider": runtime_provider,
            "solution_id": solution_id,
            "biz_role_id": biz_role_id,
            "has_instructions": bool(instructions),
            "custom_env": custom_env,
        },
        flush=True,
    )
    archived_list_payload = platform_service.run_command_json(
        [
            "agent",
            "list",
            "--workspace-id",
            workspace_id,
            "--include-archived",
            "--output",
            "json",
        ],
        user_token=user_token,
    )
    print(
        "[prod_workspaces] archived agent list response",
        {
            "workspace_id": workspace_id,
            "agent_record_id": agent_record_id,
            "payload": archived_list_payload,
        },
        flush=True,
    )
    all_agents = _extract_list_payload(archived_list_payload, "items")
    existing = next(
        (
            agent
            for agent in all_agents
            if _matches_workspace_agent(
                agent,
                name=name,
                agent_record_id=agent_record_id,
                solution_id=solution_id,
                biz_role_id=biz_role_id,
            )
        ),
        None,
    )
    print(
        "[prod_workspaces] existing workspace agent match",
        {
            "workspace_id": workspace_id,
            "agent_record_id": agent_record_id,
            "existing": existing,
        },
        flush=True,
    )
    if existing is not None and not _is_archived_workspace_agent(existing):
        print(
            "[prod_workspaces] existing workspace agent already active",
            {
                "workspace_id": workspace_id,
                "agent_record_id": agent_record_id,
                "agent": existing,
            },
            flush=True,
        )
        return {
            "ok": True,
            "agent_id": str(existing.get("id") or existing.get("agent_id") or ""),
            "workspace_id": workspace_id,
            "agent": existing,
        }
    if existing is not None:
        existing_id = str(existing.get("id") or existing.get("agent_id") or "").strip()
        if not existing_id:
            raise HTTPException(502, "archived agent is missing id")
        print(
            "[prod_workspaces] restore workspace agent command",
            {
                "workspace_id": workspace_id,
                "agent_record_id": agent_record_id,
                "agent_id": existing_id,
            },
            flush=True,
        )
        platform_service.run_command(
            ["--workspace-id", workspace_id, "agent", "restore", existing_id],
            user_token=user_token,
        )
        list_payload = platform_service.run_command_json(
            [
                "agent",
                "list",
                "--workspace-id",
                workspace_id,
                "--output",
                "json",
            ],
            user_token=user_token,
        )
        print(
            "[prod_workspaces] restored agent list response",
            {
                "workspace_id": workspace_id,
                "agent_record_id": agent_record_id,
                "payload": list_payload,
            },
            flush=True,
        )
        agents = _extract_list_payload(list_payload, "items")
        restored = next(
            (
                agent
                for agent in agents
                if str(agent.get("id") or agent.get("agent_id") or "").strip() == existing_id
                or _matches_workspace_agent(
                    agent,
                    name=name,
                    agent_record_id=agent_record_id,
                    solution_id=solution_id,
                    biz_role_id=biz_role_id,
                )
            ),
            None,
        )
        if restored is None:
            raise HTTPException(502, "restored agent was not found in workspace agent list")
        return {
            "ok": True,
            "agent_id": str(restored.get("id") or existing_id),
            "workspace_id": workspace_id,
            "agent": restored,
        }
    runtime_id = (
        _runtime_id_from_list(runtime_provider, runtimes)
        if runtimes is not None
        else _runtime_id_for_provider(
            runtime_provider,
            user_token=user_token,
            workspace_id=workspace_id,
        )
    )
    print(
        "[prod_workspaces] selected runtime",
        {
            "workspace_id": workspace_id,
            "agent_record_id": agent_record_id,
            "runtime_provider": runtime_provider,
            "runtime_id": runtime_id,
        },
        flush=True,
    )
    args = [
        "agent",
        "create",
        "--workspace-id",
        workspace_id,
        "--name",
        name,
        "--runtime-id",
        runtime_id,
        "--visibility",
        "workspace",
        "--max-concurrent-tasks",
        "50",
    ]
    if custom_env:
        args.extend(["--custom-env", json.dumps(custom_env, ensure_ascii=False)])
    if instructions:
        args.extend(["--instructions", instructions])
    args.extend(["--output", "json"])
    print(
        "[prod_workspaces] create agent command",
        {
            "workspace_id": workspace_id,
            "agent_record_id": agent_record_id,
            "args": args,
        },
        flush=True,
    )
    payload = platform_service.run_command_json(args, user_token=user_token)
    print(
        "[prod_workspaces] create agent response",
        {
            "workspace_id": workspace_id,
            "agent_record_id": agent_record_id,
            "payload": payload,
        },
        flush=True,
    )
    created_id = ""
    if isinstance(payload, dict):
        created_id = str(payload.get("id") or "").strip()

    list_payload = platform_service.run_command_json(
        [
            "agent",
            "list",
            "--workspace-id",
            workspace_id,
            "--output",
            "json",
        ],
        user_token=user_token,
    )
    print(
        "[prod_workspaces] active agent list response",
        {
            "workspace_id": workspace_id,
            "agent_record_id": agent_record_id,
            "payload": list_payload,
        },
        flush=True,
    )
    agents = _extract_list_payload(list_payload, "items")
    matched = next(
        (
            agent
            for agent in agents
            if (created_id and str(agent.get("id") or "").strip() == created_id)
            or (
                agent_record_id == _GENERAL_BLADEAI_AGENT_ID
                and str(agent.get("name") or "").strip() == "bladeai"
                and not _agent_custom_env(agent)
            )
            or (
                _agent_custom_env(agent).get("BLADEAI_SOLUTION_ID") == solution_id
                and _agent_custom_env(agent).get("BLADEAI_BIZ_ROLE_ID") == biz_role_id
            )
        ),
        None,
    )
    if matched is None:
        raise HTTPException(502, "created agent was not found in workspace agent list")
    print(
        "[prod_workspaces] created agent match",
        {
            "workspace_id": workspace_id,
            "agent_record_id": agent_record_id,
            "matched": matched,
        },
        flush=True,
    )
    return {
        "ok": True,
        "agent_id": str(matched.get("id") or created_id),
        "workspace_id": workspace_id,
        "agent": matched,
    }


def _workspace_identifier(payload: dict[str, Any], fallback_slug: str) -> str:
    for key in ("id", "workspace_id", "slug"):
        value = str(payload.get(key) or "").strip()
        if value:
            return value
    return fallback_slug


def _workspace_member_role_for_current_user(
    workspace: dict[str, Any],
    *,
    user_record: Any,
    user_token: str,
) -> str:
    existing_role = str(workspace.get("role") or "").strip().lower()
    if existing_role:
        return existing_role
    workspace_id = _workspace_identifier(workspace, "")
    if not workspace_id:
        return ""
    platform_service = get_agent_platform_service()
    try:
        payload = platform_service.run_command_json(
            ["workspace", "member", "list", workspace_id, "--output", "json"],
            user_token=user_token,
        )
    except HTTPException:
        return ""
    members = payload if isinstance(payload, list) else _extract_list_payload(payload, "items", "members")
    user_values = {
        str(getattr(user_record, "user_id", "") or "").strip().lower(),
        str(getattr(user_record, "email", "") or "").strip().lower(),
        str(getattr(user_record, "name", "") or "").strip().lower(),
    }
    user_values.discard("")
    for member in members:
        member_values = {
            str(member.get("user_id") or "").strip().lower(),
            str(member.get("id") or "").strip().lower(),
            str(member.get("email") or "").strip().lower(),
            str(member.get("name") or "").strip().lower(),
        }
        member_values.discard("")
        if user_values.intersection(member_values):
            return str(member.get("role") or "").strip().lower()
    return ""


def _resolve_selected_workspace_member(user_id: str, *, auth: AuthenticatedUser):
    user = _prod_users_by_sub().get(user_id.strip())
    if user is None:
        raise HTTPException(422, f"selected user not found: {user_id}")
    if _is_system_prod_user(user) or _is_current_auth_prod_user(user, auth):
        raise HTTPException(422, "selected user cannot be added as member")
    return _resolve_multica_user_from_prod_user(user)


def _resolve_user_token_for_workspace(workspace_id: str, *, auth: AuthenticatedUser) -> str:
    cache_key = (auth.user_id, workspace_id)
    cached = _WORKSPACE_USER_TOKEN_CACHE.get(cache_key)
    if cached:
        return cached

    auth_token = _resolve_user_token_from_auth(auth)
    platform_service = get_agent_platform_service()
    try:
        payload = platform_service.run_command_json(
            ["workspace", "get", workspace_id, "--output", "json"],
            user_token=auth_token,
        )
    except HTTPException as exc:
        raise HTTPException(404, f"workspace not found or current user cannot access it: {workspace_id}") from exc
    if isinstance(payload, dict) and str(payload.get("id") or "") == workspace_id:
        _WORKSPACE_USER_TOKEN_CACHE[cache_key] = auth_token
        return auth_token
    raise HTTPException(404, f"workspace not found or current user cannot access it: {workspace_id}")


@router.get("")
def list_user_workspaces(
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_record = _resolve_multica_user_from_auth(auth)
    user_token = user_record.token
    platform_service = get_agent_platform_service()
    payload = platform_service.run_command_json(
        ["workspace", "list", "--output", "json"],
        user_token=user_token,
    )
    items = payload if isinstance(payload, list) else payload.get("items", payload)
    if not isinstance(items, list):
        items = []
    for item in items:
        item["role"] = _workspace_member_role_for_current_user(
            item,
            user_record=user_record,
            user_token=user_token,
        )
    return {"items": items}


@router.get("/{workspace_id}")
def get_user_workspace(
    workspace_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    platform_service = get_agent_platform_service()
    payload = platform_service.run_command_json(
        ["workspace", "get", workspace_id, "--output", "json"],
        user_token=user_token,
    )
    return payload if isinstance(payload, dict) else {"data": payload}


@router.patch("/{workspace_id}")
def update_user_workspace(
    workspace_id: str,
    body: WorkspaceUpdateRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    name = body.name.strip() if body.name is not None else None
    description = body.description.strip() if body.description is not None else None
    if name is not None and not name:
        raise HTTPException(422, "name is required")
    if name is None and description is None:
        raise HTTPException(422, "no workspace updates provided")
    args = ["workspace", "update", workspace_id, "--output", "json"]
    if name is not None:
        args.extend(["--name", name])
    if description is not None:
        args.extend(["--description", description])
    payload = get_agent_platform_service().run_command_json(args, user_token=user_token)
    return payload if isinstance(payload, dict) else {"data": payload}


@router.post("")
def create_user_workspace(
    body: WorkspaceCreateRequest,
    background_tasks: BackgroundTasks,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    name = body.name.strip()
    if not name:
        raise HTTPException(422, "name is required")
    owner = _resolve_multica_user_from_auth(auth)
    system_token = _multica_system_token()
    slug = _ensure_unique_workspace_slug(_workspace_slug_from_name(name), system_token)
    description = (body.description or "").strip()
    data = _multica_system_api_json(
        method="POST",
        path="/api/workspaces",
        json_body={
            "name": name,
            "slug": slug,
            "description": description,
            "starter_issue": False,
        },
    )
    if not isinstance(data, dict):
        raise HTTPException(502, "create workspace returned invalid payload")
    print(
        "[prod_workspaces] create workspace response",
        {
            "name": name,
            "slug": slug,
            "payload": data,
        },
        flush=True,
    )
    data.setdefault("slug", slug)
    workspace_identifier = _workspace_identifier(data, slug)
    print(
        "[prod_workspaces] workspace identifier",
        {
            "name": name,
            "slug": slug,
            "workspace_identifier": workspace_identifier,
        },
        flush=True,
    )
    background_tasks.add_task(
        _finish_workspace_post_create_setup,
        workspace_identifier=workspace_identifier,
        owner_user_id=str(owner.user_id),
        member_user_ids=list(body.member_user_ids),
        agent_ids=list(body.agent_ids),
        auth=auth,
        system_token=system_token,
    )
    data["post_create_setup_status"] = "running"
    return data


@router.get("/{workspace_id}/agents")
def list_workspace_agents(
    workspace_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    platform_service = get_agent_platform_service()
    payload = platform_service.run_command_json(
        ["agent", "list", "--workspace-id", workspace_id, "--output", "json"],
        user_token=user_token,
    )
    items = payload if isinstance(payload, list) else payload.get("items", payload)
    if not isinstance(items, list):
        items = []
    return {"items": items}


@router.post("/{workspace_id}/agents")
def connect_workspace_agent(
    workspace_id: str,
    body: WorkspaceAgentConnectRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _resolve_user_token_for_workspace(workspace_id, auth=auth)
    agent_id = body.agent_id.strip()
    if not agent_id:
        raise HTTPException(422, "agent_id is required")
    try:
        return _add_workspace_agent_with_token(
            workspace_id=workspace_id,
            agent_record_id=agent_id,
            user_token=_multica_system_token(),
            owner_user_id=auth.user_id,
        )
    except HTTPException as exc:
        raise HTTPException(exc.status_code, "连接失败，请稍后手动连接") from exc


@router.delete("/{workspace_id}/agents/{agent_id}")
def archive_workspace_agent(
    workspace_id: str,
    agent_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _resolve_user_token_for_workspace(workspace_id, auth=auth)
    normalized_agent_id = agent_id.strip()
    if not normalized_agent_id:
        raise HTTPException(422, "agent_id is required")
    print(
        "[prod_workspaces] archive workspace agent command",
        {
            "workspace_id": workspace_id,
            "agent_id": normalized_agent_id,
        },
        flush=True,
    )
    get_agent_platform_service().run_command(
        ["--workspace-id", workspace_id, "agent", "archive", normalized_agent_id],
        user_token=_multica_system_token(),
    )
    return {"ok": True}


@router.get("/{workspace_id}/members")
def list_workspace_members(
    workspace_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    platform_service = get_agent_platform_service()
    payload = platform_service.run_command_json(
        ["workspace", "member", "list", workspace_id, "--output", "json"],
        user_token=user_token,
    )
    items = payload if isinstance(payload, list) else _extract_list_payload(payload, "items", "members")
    return {"items": items}


@router.post("/{workspace_id}/members")
def add_workspace_member(
    workspace_id: str,
    body: WorkspaceMemberAddRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _resolve_user_token_for_workspace(workspace_id, auth=auth)
    record = _resolve_selected_workspace_member(body.user_id, auth=auth)
    return _add_workspace_member_with_system_token(
        workspace_id=workspace_id,
        user_id=record.user_id,
        role=body.role or "member",
    )


@router.delete("/{workspace_id}/members/{user_id}")
def delete_workspace_member(
    workspace_id: str,
    user_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _resolve_user_token_for_workspace(workspace_id, auth=auth)
    normalized_user_id = user_id.strip()
    if not normalized_user_id:
        raise HTTPException(422, "user_id is required")
    _multica_system_api_json(
        method="DELETE",
        path=f"/api/system/workspaces/{workspace_id}/members/{normalized_user_id}",
    )
    return {"ok": True}


@router.get("/{workspace_id}/assistant-session")
def get_workspace_assistant_session(
    workspace_id: str,
    biz_role_id: str = "multica_assistant",
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _resolve_user_token_for_workspace(workspace_id, auth=auth)
    role_id = biz_role_id.strip()
    if not role_id:
        raise HTTPException(422, "biz_role_id is required")
    store = get_workspace_assistant_session_store()
    return store.get_session(
        user_id=auth.user_id,
        workspace_id=workspace_id,
        biz_role_id=role_id,
    )


@router.put("/{workspace_id}/assistant-session")
def upsert_workspace_assistant_session(
    workspace_id: str,
    body: WorkspaceAssistantSessionUpsertRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    _resolve_user_token_for_workspace(workspace_id, auth=auth)
    store = get_workspace_assistant_session_store()
    return store.upsert_session(
        user_id=auth.user_id,
        workspace_id=workspace_id,
        biz_role_id=body.biz_role_id.strip(),
        session_id=body.session_id.strip(),
    )


@router.get("/{workspace_id}/issues/query")
def query_workspace_issues(
    workspace_id: str,
    request: Request,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    return _multica_api_json(
        user_token=user_token,
        method="GET",
        path="/api/issues",
        params=_forward_query_params(request, workspace_id=workspace_id),
    )


@router.get("/{workspace_id}/issues/grouped")
def query_workspace_grouped_issues(
    workspace_id: str,
    request: Request,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    return _multica_api_json(
        user_token=user_token,
        method="GET",
        path="/api/issues/grouped",
        params=_forward_query_params(request, workspace_id=workspace_id),
    )


@router.get("/{workspace_id}/issues/child-progress")
def query_workspace_child_issue_progress(
    workspace_id: str,
    request: Request,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    return _multica_api_json(
        user_token=user_token,
        method="GET",
        path="/api/issues/child-progress",
        params=_forward_query_params(request, workspace_id=workspace_id),
    )


@router.get("/{workspace_id}/issues/{issue_id}")
def get_workspace_issue(
    workspace_id: str,
    issue_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    return _multica_api_json(
        user_token=user_token,
        method="GET",
        path=f"/api/issues/{issue_id}",
        params={"workspace_id": workspace_id},
    )


@router.put("/{workspace_id}/issues/{issue_id}")
async def update_workspace_issue(
    workspace_id: str,
    issue_id: str,
    request: Request,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    body = await request.json()
    return _multica_api_json(
        user_token=user_token,
        method="PUT",
        path=f"/api/issues/{issue_id}",
        params={"workspace_id": workspace_id},
        json_body=body,
    )


@router.get("/{workspace_id}/issues/{issue_id}/timeline")
def get_workspace_issue_timeline(
    workspace_id: str,
    issue_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    return _multica_api_json(
        user_token=user_token,
        method="GET",
        path=f"/api/issues/{issue_id}/timeline",
        params={"workspace_id": workspace_id},
    )


@router.get("/{workspace_id}/issues/{issue_id}/task-runs")
def get_workspace_issue_task_runs(
    workspace_id: str,
    issue_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    return _multica_api_json(
        user_token=user_token,
        method="GET",
        path=f"/api/issues/{issue_id}/task-runs",
        params={"workspace_id": workspace_id},
    )


@router.get("/{workspace_id}/issues/{issue_id}/usage")
def get_workspace_issue_usage(
    workspace_id: str,
    issue_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    return _multica_api_json(
        user_token=user_token,
        method="GET",
        path=f"/api/issues/{issue_id}/usage",
        params={"workspace_id": workspace_id},
    )


@router.post("/{workspace_id}/issues")
def create_workspace_issue(
    workspace_id: str,
    body: WorkspaceIssueCreateRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    title = body.title.strip()
    if not title:
        raise HTTPException(422, "title is required")
    priority = (body.priority or "").strip().lower()
    if priority and priority not in _ISSUE_PRIORITY_SET:
        raise HTTPException(422, "invalid priority")
    status = (body.status or "").strip().lower()
    if status and status not in _ISSUE_STATUS_SET:
        raise HTTPException(422, "invalid status")
    assignee = (body.assignee or "").strip()
    assignee_type = (body.assignee_type or "").strip().lower()
    assignee_id = (body.assignee_id or "").strip()
    if assignee and assignee_id:
        raise HTTPException(422, "assignee and assignee_id cannot both be set")
    if assignee_type and assignee_type not in _ISSUE_ASSIGNEE_TYPE_SET:
        raise HTTPException(422, "invalid assignee_type")
    if assignee_type and not assignee_id:
        raise HTTPException(422, "assignee_type requires assignee_id")

    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    platform_service = get_agent_platform_service()
    args = [
        "issue",
        "create",
        "--workspace-id",
        workspace_id,
        "--title",
        title,
        "--output",
        "json",
    ]
    description = (body.description or "").strip()
    if description:
        args.extend(["--description", description])
    if priority:
        args.extend(["--priority", priority])
    if status:
        args.extend(["--status", status])
    if assignee_id:
        args.extend(["--assignee-id", assignee_id])
    elif assignee:
        args.extend(["--assignee", assignee])
    project = (body.project or "").strip()
    if project:
        args.extend(["--project", project])

    payload = platform_service.run_command_json(args, user_token=user_token)
    return payload if isinstance(payload, dict) else {"data": payload}


@router.get("/{workspace_id}/issues")
def list_workspace_issues(
    workspace_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
):
    user_token = _resolve_user_token_for_workspace(workspace_id, auth=auth)
    platform_service = get_agent_platform_service()
    payload = platform_service.run_command_json(
        ["issue", "list", "--workspace-id", workspace_id, "--output", "json"],
        user_token=user_token,
    )
    items = _extract_list_payload(payload, "issues", "data", "results")

    workspace_payload = platform_service.run_command_json(
        ["workspace", "get", workspace_id, "--output", "json"],
        user_token=user_token,
    )
    workspace_slug = ""
    if isinstance(workspace_payload, dict):
        workspace_slug = str(workspace_payload.get("slug") or "").strip()
    base_url = _multica_server_base_url()
    if workspace_slug and base_url:
        for item in items:
            issue_id = str(item.get("id") or item.get("issue_id") or "").strip()
            if not issue_id:
                continue
            item["issue_url"] = f"{base_url}/{workspace_slug}/issues/{issue_id}"
    return {"items": items}

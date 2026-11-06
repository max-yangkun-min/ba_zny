"""Administrator-only BA session concurrency limits.

Container CPU, memory, storage, PID and device IO policy is owned by BSS.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field, model_validator

from blade_agent.host.sandbox import SessionConcurrencyLimits
from blade_agent.server import deps
from blade_agent.server.auth import PLATFORM_USER_ID, AuthenticatedUser, UserDB
from blade_agent.server.platform_config_fanout import config_apply_lock, publish_reload
from blade_agent.server.runtime_sandbox_limits import (
    MAX_ACTIVE_SESSIONS_PER_USER,
    RUNTIME_SANDBOX_LIMITS_KEY,
    RuntimeSandboxLimitsStore,
    SandboxLimitsError,
)

from .admin_env import _require_admin

router = APIRouter(prefix="/api/admin/sandbox-limits", tags=["admin-session-limits"])


class SandboxLimitsBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    max_active_sessions_per_user: int = Field(
        ge=1,
        le=MAX_ACTIVE_SESSIONS_PER_USER,
        strict=True,
        description="每用户同时执行的会话上限，等待用户回答或确认不计入",
    )

    @model_validator(mode="before")
    @classmethod
    def reject_container_limits(cls, value: object) -> object:
        retired = {
            "io_limits",
            "persistent_mem_limit",
            "persistent_storage_size",
            "temp_mem_limit",
            "temp_storage_size",
            "cpu_limit_max_cores",
            "pids_limit",
        }
        if isinstance(value, dict) and retired.intersection(value):
            raise ValueError("容器资源由 BSS 统一管理；此接口仅设置每用户会话并发数")
        return value


class SandboxLimitsResponse(BaseModel):
    max_active_sessions_per_user: int

    @classmethod
    def of(cls, limits: SessionConcurrencyLimits) -> "SandboxLimitsResponse":
        return cls(max_active_sessions_per_user=limits.max_active_sessions_per_user)


@router.get("")
def read_sandbox_limits(
    _: AuthenticatedUser = Depends(_require_admin),
    store: RuntimeSandboxLimitsStore = Depends(deps.get_runtime_sandbox_limits_store),
) -> SandboxLimitsResponse:
    return SandboxLimitsResponse.of(store.load_limits())


class UserSandboxLimitsBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # null clears the override and lets the platform value apply again.
    max_active_sessions_per_user: int | None = Field(
        default=None,
        ge=1,
        le=MAX_ACTIVE_SESSIONS_PER_USER,
        strict=True,
        description="该用户的同时执行会话上限；传 null 清除覆盖，回落到全局设置",
    )


class UserSandboxLimitsResponse(BaseModel):
    user_id: str
    max_active_sessions_per_user: int | None
    # The value actually enforced for this user, after the platform fallback.
    effective_max_active_sessions_per_user: int
    # Resolved from the account table so the list never depends on a directory
    # page that may not contain this user. The account name keeps two people with
    # the same display name distinguishable.
    display_name: str | None = None
    username: str | None = None


class UserSandboxLimitsListResponse(BaseModel):
    items: list[UserSandboxLimitsResponse]


class UserDirectoryEntry(BaseModel):
    user_id: str
    username: str
    display_name: str | None = None


class UserDirectoryResponse(BaseModel):
    items: list[UserDirectoryEntry]
    # True when more accounts matched than were returned, so the caller can ask
    # for a narrower search instead of silently hiding eligible users.
    truncated: bool = False


@router.get("/users/directory")
def search_user_directory(
    q: str = Query(default="", max_length=64, description="按姓名或账号搜索"),
    limit: int = Query(default=20, ge=1, le=50),
    _: AuthenticatedUser = Depends(_require_admin),
    user_db: UserDB = Depends(deps.get_user_db),
) -> UserDirectoryResponse:
    """Search every account, not just those with a session on this node.

    The session console only lists users with a retained session or sandbox on
    the local Go node, so a new user or one on another node would be impossible
    to give a limit. Filtering and limiting happen in SQL: the picker calls this
    on every keystroke, and loading the whole account table per character would
    spend worker capacity on a query whose result is one page.
    """
    # Users that already have a rule are not offerable, and the exclusion happens
    # inside the query: dropping them afterwards would empty a full page and
    # report "no match" while later accounts still qualify, and materializing the
    # rule ids first would make every keystroke cost the whole rule set.
    # One extra row tells us whether the page was cut short without a COUNT.
    rows = user_db.search_users(
        q, limit + 1, exclude_preference_key=RUNTIME_SANDBOX_LIMITS_KEY
    )
    truncated = len(rows) > limit
    return UserDirectoryResponse(
        truncated=truncated,
        items=[
            UserDirectoryEntry(
                user_id=user_id,
                username=username or user_id,
                display_name=(display_name or None),
            )
            for user_id, username, display_name in rows[:limit]
        ],
    )


def _reject_platform_user(user_id: str) -> str:
    """Guard the user-scoped routes against the administrator row.

    The platform row lives under the same preference key, so accepting this id
    would let a per-user write replace the administrator setting and drop the
    retired fields that ``save_limits`` deliberately keeps.
    """
    if user_id == PLATFORM_USER_ID:
        raise HTTPException(
            status_code=400, detail="该标识为平台配置，请使用全局会话并发接口"
        )
    return user_id


@router.get("/users")
def list_user_sandbox_limits(
    _: AuthenticatedUser = Depends(_require_admin),
    store: RuntimeSandboxLimitsStore = Depends(deps.get_runtime_sandbox_limits_store),
    user_db: UserDB = Depends(deps.get_user_db),
) -> UserSandboxLimitsListResponse:
    rules = store.list_user_limits()
    platform = store.load_limits().max_active_sessions_per_user
    # Names come from the exact rule ids. Asking a directory page instead would
    # leave every rule outside that page displaying a raw id.
    labels = user_db.user_labels([user_id for user_id, _ in rules])
    return UserSandboxLimitsListResponse(
        items=[
            UserSandboxLimitsResponse(
                user_id=user_id,
                max_active_sessions_per_user=limit,
                effective_max_active_sessions_per_user=(
                    platform if limit is None else limit
                ),
                display_name=(labels.get(user_id) or (None, None))[0],
                username=(labels.get(user_id) or (None, None))[1],
            )
            for user_id, limit in rules
        ]
    )


@router.get("/users/{user_id}")
def read_user_sandbox_limits(
    user_id: str = Depends(_reject_platform_user),
    _: AuthenticatedUser = Depends(_require_admin),
    store: RuntimeSandboxLimitsStore = Depends(deps.get_runtime_sandbox_limits_store),
) -> UserSandboxLimitsResponse:
    override = store.load_user_limit(user_id)
    platform = store.load_limits().max_active_sessions_per_user
    return UserSandboxLimitsResponse(
        user_id=user_id,
        max_active_sessions_per_user=override,
        effective_max_active_sessions_per_user=(
            platform if override is None else override
        ),
    )


@router.put("/users/{user_id}")
def write_user_sandbox_limits(
    body: UserSandboxLimitsBody,
    user_id: str = Depends(_reject_platform_user),
    _: AuthenticatedUser = Depends(_require_admin),
    store: RuntimeSandboxLimitsStore = Depends(deps.get_runtime_sandbox_limits_store),
) -> UserSandboxLimitsResponse:
    try:
        override = store.save_user_limit(user_id, body.max_active_sessions_per_user)
    except SandboxLimitsError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    platform = store.load_limits().max_active_sessions_per_user
    # The runner rereads the limit on each admission, so publishing a reload
    # only refreshes in-process copies; it is not what makes the value take effect.
    publish_reload("sandbox_limits")
    return UserSandboxLimitsResponse(
        user_id=user_id,
        max_active_sessions_per_user=override,
        effective_max_active_sessions_per_user=(
            platform if override is None else override
        ),
    )


@router.put("")
def write_sandbox_limits(
    body: SandboxLimitsBody,
    _: AuthenticatedUser = Depends(_require_admin),
    store: RuntimeSandboxLimitsStore = Depends(deps.get_runtime_sandbox_limits_store),
) -> SandboxLimitsResponse:
    try:
        with config_apply_lock("sandbox_limits"):
            saved = store.save_limits(
                SessionConcurrencyLimits(body.max_active_sessions_per_user)
            )
    except SandboxLimitsError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    publish_reload("sandbox_limits")
    return SandboxLimitsResponse.of(saved)

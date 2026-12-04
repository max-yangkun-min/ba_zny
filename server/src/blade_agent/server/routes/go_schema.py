"""Typed OpenAPI declarations for HTTP endpoints served by Go.

The export supplies HTTP schemas to the gateway's OpenAPI builder. Go declares
WebSocket upgrades, including Daemon and terminal streams, in its route table.
The HTTP stubs fail closed if called directly on Python.
"""

from __future__ import annotations

from typing import Any, Literal, NoReturn

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, Response, UploadFile
from pydantic import BaseModel, Field

from blade_agent.server.deps import (
    get_current_user_id,
    get_current_user_id_with_query_token,
)


from .sessions import CreateSessionRequest


router = APIRouter(prefix="/api/sessions", tags=["sessions"])
export_only_router = APIRouter(prefix="/api/sessions", tags=["sessions"])
search_router = APIRouter(tags=["search"])
public_router = APIRouter(tags=["share"])
browser_router = APIRouter(prefix="/api/sessions", tags=["session-browser"])
browser_channel_router = APIRouter(prefix="/api/browser", tags=["browser"])
user_settings_router = APIRouter(tags=["user-settings"])
phone_router = APIRouter(tags=["phone"])
public_config_router = APIRouter(tags=["config"])
agent_board_router = APIRouter(prefix="/api/agent-board", tags=["agent-board"])

_PUBLIC_CONFIG_ASSET_RESPONSES: dict[int | str, dict[str, Any]] = {
    200: {
        "description": "Hosted public configuration asset",
        "content": {
            "application/octet-stream": {
                "schema": {"type": "string", "format": "binary"}
            }
        },
    }
}


class RenameFileRequest(BaseModel):
    new_name: str


class ShareFileRequest(BaseModel):
    source_path: str
    link_name: str = ""
    share_folder: str = ""


class CreateShareRequest(BaseModel):
    ttl_seconds: int | None = Field(default=None, ge=1)


ReplayMode = Literal["sandbox_files_only", "live_tools"]
ReplayPreset = Literal["formal", "technical"]


class ReplayOptions(BaseModel):
    speed: Literal[1, 2, 5] | None = None
    hide_failed_tools: bool | None = None
    on_mismatch: Literal["silent", "ask"] | None = None
    show_input_hint: bool | None = None
    show_next_button: bool | None = None


class CreateReplayRequest(ReplayOptions):
    mode: ReplayMode = "sandbox_files_only"
    preset: ReplayPreset = "formal"


class ReplayToolAction(BaseModel):
    id: str
    choice: Literal["retry", "skip", "stop"]


class PatchReplayRequest(ReplayOptions):
    status: Literal["autonomous"] | None = None
    record_workspace_snapshots: bool | None = None
    tool_action: ReplayToolAction | None = None


class ReplaySessionCreated(BaseModel):
    session_id: str


class ReplayPreviewResponse(BaseModel):
    session_id: str
    intent: str
    supported: bool
    reason: str | None


class UserPreferenceValue(BaseModel):
    value: str | None


class UserPreferenceValues(BaseModel):
    values: dict[str, str | None] = Field(
        description="每个请求的 key 都会出现；没有存过的 key 为 null。值原样返回，不做归一。"
    )


class SetUserPreferenceRequest(BaseModel):
    value: str


class EnvBucket(BaseModel):
    bucket: str
    env: dict[str, str]


class PublicConfigAsset(BaseModel):
    url: str | None = None


class PublicConfigManifest(BaseModel):
    version: int = Field(ge=1)
    values: dict[str, Any]
    assets: dict[str, PublicConfigAsset]


class SetEnvBucketRequest(BaseModel):
    env: dict[str, str]


class ProjectTaskSummary(BaseModel):
    project_id: int
    todo: int
    running: int
    ended: int
    archive: int


class BoardTaskSummary(BaseModel):
    projects: list[ProjectTaskSummary] = Field(
        description="当前用户可见的每个项目一条（与 GET /api/agent-board/projects 同一可见范围），没有任务的项目计数全为 0。"
    )


# These declarations describe Go JSON; no Python route serializes these models.
class SessionSearchMatch(BaseModel):
    field: str
    snippet: dict[str, str] | None


class SessionQueryItem(BaseModel):
    id: str
    intent: str
    status: str
    created_at: str
    updated_at: str
    plan_summary: str | None
    user_id: str | None
    template_id: None = Field(default=None, deprecated=True)
    solution_id: str | None
    solution_ref: dict[str, Any] | None
    biz_role_id: str | None
    workspace_id: str | None
    workspace_path: str | None
    model: str | None
    compaction_ratio: float | None
    enable_thinking: bool | None
    shared: bool
    memory_enabled: bool
    is_persistent: bool
    initiator: str | None = None
    is_headless: bool
    replay_state: Any
    is_pinned: bool
    pinned_at: str | None
    is_example: bool
    disable_tools: list[str]
    ba_version: str | None
    sandbox_version: str | None
    chat_group_id: str | None
    viewer_role: str
    anonymous: bool | None = None
    ports: list[dict[str, int]] | None = None
    env: dict[str, Any] | None = None
    match: SessionSearchMatch | None = None


class SessionQueryDetail(SessionQueryItem):
    parent_session_id: str | None = None
    subagent_name: str | None = None
    subagent_readonly: bool | None = None
    history_busy: bool | None = Field(default=None, description="Whether the history writer is occupied; absent means unknown.")
    solution: dict[str, Any] | None
    session_setup: dict[str, Any] | None
    preview_url: str | None


class SessionQueryPage(BaseModel):
    items: list[SessionQueryItem]
    total: int
    limit: int
    offset: int
    content_match_truncated: bool | None = None
    indexing: bool | None = None


class TurnContentBlock(BaseModel):
    type: str
    content: Any
    tool_call_id: str | None
    delivery_id: str | None
    tool_name: str | None
    display_name: str | None


class TurnToolCall(BaseModel):
    id: str
    tool_name: str
    display_name: str
    arguments: str
    status: str
    result: Any
    duration_ms: int | None
    started_at: str | None
    ran_in_parallel: bool
    subagent_runs: list[dict[str, Any]]
    pending_question_ref: dict[str, Any] | None
    workflow_steps: list[dict[str, Any]] | None
    evidence: Any = None


class SessionQueryTurn(BaseModel):
    id: str
    sequence: int
    turn_id: str
    loop_id: str
    kind: str
    role: str
    status: str
    error_message: str | None
    blocks: list[TurnContentBlock]
    tool_calls: list[TurnToolCall]
    model: str | None
    usage: dict[str, Any] | None
    duration_ms: int | None
    first_token_ms: int | None
    stream_duration_ms: int | None
    first_token_delivery_ms: float | None
    started_at: str | None
    has_reported_timing: bool
    context_window: int
    memory_refs: list[dict[str, Any]] | None
    parent_fork_tool_call_id: str | None
    context_kind: str | None
    context_key: str | None
    context_name: str | None
    context_order: int | None
    context_action: str | None
    context_revision: str | None
    context_content: Any
    display_title: str | None
    display_summary: str | None
    sources: list[Any] | None
    client_request_id: str | None
    refs: list[dict[str, Any]] | None = None
    context_attachments: list[dict[str, Any]] | None = None
    topic_asset_refs: list[dict[str, str]] | None
    compaction_id: str | None
    summary_preview: str | None
    summary_full: str | None
    archived_count: int | None
    archived_files: list[dict[str, Any]] | None
    archived_tool_calls: list[dict[str, Any]] | None
    tokens_before: int | None
    tokens_after: int | None
    saved_ratio: float | None
    trigger: str | None
    failure_reason: str | None
    fallback_applied: bool | None
    post_chat_followup: dict[str, Any] | None


class SessionQueryLogCursor(BaseModel):
    after_log_seq: int
    epoch: int


class SessionQueryTurnsPage(BaseModel):
    log_cursor: SessionQueryLogCursor | None = None
    turns: list[SessionQueryTurn]
    next_before: str | None
    current_mode: str


class SessionHistoryNode(BaseModel):
    id: str
    parent_id: str | None
    kind: str
    role: str
    timestamp: str | None
    preview: str
    content: Any
    tool_calls: list[dict[str, Any]] | None
    usage: dict[str, Any] | None
    total_tokens: int | float
    token_diff: int | float
    is_deprecated: bool
    loop_name: str


class SessionQueryHistory(BaseModel):
    nodes: list[SessionHistoryNode]
    active_branch: str | None
    branches: list[str]


class SessionHistoryPage(BaseModel):
    nodes: list[SessionHistoryNode]
    total: int


class SessionTurnIndexItem(BaseModel):
    entry_id: str
    preview: str
    created_at: str | None


class SessionTurnIndex(BaseModel):
    session_id: str
    items: list[SessionTurnIndexItem]


class HistoricalCommand(BaseModel):
    delivery_id: str
    tool_call_id: str | None
    action: str
    payload: Any


class GlobalSearchItem(BaseModel):
    type: str
    session: SessionQueryItem
    snippet: str
    matched: str
    path: str | None = None
    name: str | None = None


class GlobalSearchResult(BaseModel):
    items: list[GlobalSearchItem]
    truncated: bool
    indexing: bool


def _go_owned_route() -> NoReturn:
    """Keep direct-uvicorn fallbacks from executing a removed Python route."""
    raise HTTPException(status_code=404, detail="Not Found")


@router.get("/{session_id}/replay/preview", response_model=ReplayPreviewResponse)
async def preview_replay(session_id: str, user_id: str = Depends(get_current_user_id)):
    _go_owned_route()


@router.post("/{session_id}/replay", response_model=ReplaySessionCreated)
async def create_replay(session_id: str, body: CreateReplayRequest, user_id: str = Depends(get_current_user_id)):
    _go_owned_route()


@router.patch("/{session_id}/replay")
async def update_replay(session_id: str, body: PatchReplayRequest, user_id: str = Depends(get_current_user_id)):
    _go_owned_route()


@router.post("/replay/import", response_model=ReplaySessionCreated)
async def import_replay(
    file: UploadFile = File(),
    mode: ReplayMode = Form(),
    preset: ReplayPreset = Form(default="formal"),
    name: str | None = Form(default=None),
    user_id: str = Depends(get_current_user_id),
):
    _go_owned_route()


@export_only_router.post("", response_model=ReplaySessionCreated)
async def create_session(body: CreateSessionRequest):
    _go_owned_route()


@router.get("", response_model=SessionQueryPage)
async def list_sessions(
    limit: int = Query(default=20, ge=1),
    offset: int = Query(default=0, ge=0),
    solution_id: str | None = None,
    solution_registry_id: str | None = None,
    chat_group_id: str | None = None,
    sort: Literal["created", "activity"] = Query(default="created", description="Ordering for the session list without a search query."),
    q: str = Query(default="", description="Title/content search; cannot combine with chat_group_id or solution_registry_id. Truncated to 200 characters."),
    user_id: str = Depends(get_current_user_id),
):
    _go_owned_route()


@router.get("/{session_id}", response_model=SessionQueryDetail)
async def get_session(session_id: str, user_id: str = Depends(get_current_user_id)):
    _go_owned_route()


@router.get("/{session_id}/messages", response_model=list[dict[str, Any]])
async def get_messages(
    session_id: str,
    input_run_id: str | None = Query(default=None, min_length=1, max_length=128),
    tool_call_id: str | None = Query(default=None, min_length=1, max_length=128),
    scope: Literal["inputs"] | None = Query(
        default=None,
        description="Use inputs to return user inputs, question answers and recovery predecessors. Cannot combine with other filters.",
    ),
    user_id: str = Depends(get_current_user_id),
):
    """Raw active-branch records and annotations; Context is visible only to the owner."""
    _go_owned_route()


@router.get("/{session_id}/turns", response_model=SessionQueryTurnsPage)
async def get_turns(
    session_id: str,
    limit: int = Query(default=40, ge=1, le=100),
    before: str | None = None,
    from_entry_id: str | None = Query(default=None, description="Return the tail from this entry; cannot combine with before."),
    user_id: str = Depends(get_current_user_id),
):
    _go_owned_route()


@router.get("/{session_id}/history", response_model=SessionQueryHistory | SessionHistoryPage)
async def get_history(
    session_id: str,
    offset: int | None = Query(default=None, ge=0),
    limit: int | None = Query(default=None, ge=1, le=100),
    user_id: str = Depends(get_current_user_id),
):
    """With offset or limit, return a page of active, non-deprecated conversation nodes."""
    _go_owned_route()


@router.get("/{session_id}/turn-index", response_model=SessionTurnIndex)
async def get_turn_index(session_id: str, user_id: str = Depends(get_current_user_id)):
    _go_owned_route()


@router.get("/{session_id}/turn-commands", response_model=list[HistoricalCommand])
async def get_turn_commands(session_id: str, user_id: str = Depends(get_current_user_id)):
    _go_owned_route()


@search_router.get("/api/search", response_model=GlobalSearchResult)
async def search_sessions(
    q: str = Query(min_length=1, max_length=200),
    limit: int = Query(default=50, ge=1, le=100),
    user_id: str = Depends(get_current_user_id),
):
    _go_owned_route()


@router.get("/{session_id}/ls")
@router.get("/{session_id}/ls/")
@router.get("/{session_id}/ls/{workspace_path:path}")
async def list_dir(
    session_id: str,
    workspace_path: str = ".",
    show_hidden: bool = False,
    user_id: str = Depends(get_current_user_id),
):
    """List files in a directory under a session's sandbox."""
    _go_owned_route()


@router.post("/{session_id}/upload")
@router.post("/{session_id}/upload/")
@router.post("/{session_id}/upload/{workspace_path:path}")
async def upload_files(
    session_id: str,
    workspace_path: str = ".",
    files: list[UploadFile] | None = File(default=None),
    paths: str | None = Form(default=None),
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """Upload files to a directory under a session's sandbox."""
    _go_owned_route()


@router.delete("/{session_id}/files/{file_path:path}")
async def delete_file_or_dir(
    session_id: str,
    file_path: str,
    user_id: str = Depends(get_current_user_id),
):
    _go_owned_route()


@router.post("/{session_id}/files/{file_path:path}/rename")
async def rename_file(
    session_id: str,
    file_path: str,
    body: RenameFileRequest,
    user_id: str = Depends(get_current_user_id),
):
    _go_owned_route()


@router.post("/{session_id}/files/{file_path:path}/copy")
async def copy_file(
    session_id: str,
    file_path: str,
    user_id: str = Depends(get_current_user_id),
):
    _go_owned_route()


@router.post("/{session_id}/share-file")
async def share_file(
    session_id: str,
    body: ShareFileRequest,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """Share a file or directory into .share by copying content."""
    _go_owned_route()


@router.get("/{session_id}/download-dir/{workspace_path:path}")
def download_dir(
    session_id: str,
    workspace_path: str,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """Download a directory as a zip archive."""
    _go_owned_route()


@router.get("/{session_id}/export")
def export_session(
    session_id: str,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """将 session 根目录打包为 zip 导出。"""
    _go_owned_route()


@router.put("/{session_id}/files/{file_path:path}")
async def write_file(
    session_id: str,
    file_path: str,
    body: dict,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """Write content to a file in a session's sandbox directory."""
    _go_owned_route()


@router.get("/{session_id}/files/{file_path:path}")
async def read_file(
    session_id: str,
    file_path: str,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """Read a file from a session's sandbox directory."""
    _go_owned_route()


@router.get("/{session_id}/serve/{file_path:path}")
async def serve_workspace_file(
    session_id: str,
    file_path: str,
    user_id: str = Depends(get_current_user_id_with_query_token),
):
    """Serve a workspace file with its native MIME type for iframe preview."""
    _go_owned_route()


@router.get("/{session_id}/checkpoints")
def list_checkpoints(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
):
    _go_owned_route()


@public_router.post("/api/sessions/{session_id}/share")
def create_share(
    session_id: str,
    body: CreateShareRequest | None = None,
    user_id: str = Depends(get_current_user_id),
):
    _go_owned_route()


@public_router.delete("/api/sessions/{session_id}/share/{token}")
def revoke_share(
    session_id: str,
    token: str,
    user_id: str = Depends(get_current_user_id),
):
    _go_owned_route()


@public_router.get("/api/share/{token}")
def get_shared_session(token: str):
    _go_owned_route()


@user_settings_router.get("/api/user/preferences")
def get_user_preferences(
    key: list[str] = Query(
        ...,
        description="要读取的偏好 key，可重复传多个（最多 50 个）",
        min_length=1,
        max_length=50,
    ),
    user_id: str = Depends(get_current_user_id),
) -> UserPreferenceValues:
    """Read several preferences of the current user in one request.

    Keys must be named explicitly; there is no way to list every stored
    preference.
    """
    _go_owned_route()


@user_settings_router.get("/api/user/preferences/{key}")
def get_user_preference(
    key: str,
    user_id: str = Depends(get_current_user_id),
) -> UserPreferenceValue:
    """Read one preference of the current user."""
    _go_owned_route()


@user_settings_router.put("/api/user/preferences/{key}")
def set_user_preference(
    key: str,
    body: SetUserPreferenceRequest,
    user_id: str = Depends(get_current_user_id),
) -> UserPreferenceValue:
    """Write one preference of the current user."""
    _go_owned_route()


@user_settings_router.get("/api/users/me/preferences/sandbox.persistent_default")
def get_persistent_default_preference(
    user_id: str = Depends(get_current_user_id),
) -> UserPreferenceValue:
    """Read whether new sandboxes default to persistent."""
    _go_owned_route()


@user_settings_router.put("/api/users/me/preferences/sandbox.persistent_default")
def set_persistent_default_preference(
    body: SetUserPreferenceRequest,
    user_id: str = Depends(get_current_user_id),
) -> UserPreferenceValue:
    """Write whether new sandboxes default to persistent."""
    _go_owned_route()


@user_settings_router.get("/api/user/env-buckets")
def list_env_buckets(
    user_id: str = Depends(get_current_user_id),
) -> list[EnvBucket]:
    """List the current user's environment buckets."""
    _go_owned_route()


@user_settings_router.get("/api/user/env-buckets/{bucket:path}")
def get_env_bucket(
    bucket: str,
    user_id: str = Depends(get_current_user_id),
) -> EnvBucket:
    """Read one environment bucket."""
    _go_owned_route()


@user_settings_router.put("/api/user/env-buckets/{bucket:path}")
def set_env_bucket(
    bucket: str,
    body: SetEnvBucketRequest,
    user_id: str = Depends(get_current_user_id),
) -> EnvBucket:
    """Replace one environment bucket."""
    _go_owned_route()


@user_settings_router.delete("/api/user/env-buckets/{bucket:path}")
def delete_env_bucket(
    bucket: str,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, str]:
    """Delete one environment bucket."""
    _go_owned_route()


@user_settings_router.get("/api/users/me/config/{key}")
async def get_user_config_value(
    key: str,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, Any]:
    """Read one key of the current user's effective Blade OAuth configuration."""
    _go_owned_route()


@public_config_router.get("/api/config/public")
def get_public_config() -> PublicConfigManifest:
    """Return the dynamic public OAuth configuration for Blade Agent."""
    _go_owned_route()


@public_config_router.get(
    "/api/config/public/assets/{key}",
    response_class=Response,
    responses=_PUBLIC_CONFIG_ASSET_RESPONSES,
)
def get_public_config_asset(
    key: str,
    v: str | None = Query(
        default=None, max_length=128, description="Hosted asset version ID"
    ),
) -> Response:
    """Return one hosted public configuration asset on the Agent origin."""
    _go_owned_route()


@agent_board_router.get("/projects/{project_id}/sessions")
async def list_project_sessions(
    project_id: int, user_id: str = Depends(get_current_user_id),
):
    _go_owned_route()


_BOARD_TASK_READ_ERRORS: dict[int | str, dict[str, Any]] = {
    404: {"description": "项目或任务不存在，或当前用户无权访问"},
    503: {"description": "看板存储不可用"},
    504: {"description": "看板存储查询超时"},
}


@agent_board_router.get(
    "/projects/{project_id}/board-tasks", responses=_BOARD_TASK_READ_ERRORS
)
def list_board_tasks(project_id: int, user_id: str = Depends(get_current_user_id)):
    _go_owned_route()


@agent_board_router.get(
    "/projects/{project_id}/board-tasks/{task_id}", responses=_BOARD_TASK_READ_ERRORS
)
def get_board_task(
    project_id: int, task_id: int, user_id: str = Depends(get_current_user_id),
):
    _go_owned_route()


@agent_board_router.get("/board-task-summary")
def get_board_task_summary(
    user_id: str = Depends(get_current_user_id),
) -> BoardTaskSummary:
    """Task counts per board column for every project visible to the caller."""
    _go_owned_route()


class BrowserCommand(BaseModel):
    session_id: str
    action: str
    args: dict[str, Any] = Field(default_factory=dict)


@browser_channel_router.post("/command")
async def post_browser_command(
    payload: BrowserCommand,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, Any]:
    _go_owned_route()


@browser_channel_router.get("/status")
async def get_browser_status(
    session_id: str = Query(...),
    user_id: str = Depends(get_current_user_id),
) -> dict[str, Any]:
    _go_owned_route()


@browser_channel_router.get("/clients")
async def get_browser_clients(
    user_id: str = Depends(get_current_user_id),
) -> dict[str, Any]:
    """返回当前用户的插件连接状态，供桌面端安装引导使用。"""
    _go_owned_route()


@browser_router.get("/{session_id}/browser/capability")
async def browser_capability(session_id: str, user_id: str = Depends(get_current_user_id)) -> Response:
    _go_owned_route()


@browser_router.get("/{session_id}/browser/health")
async def browser_health(session_id: str, user_id: str = Depends(get_current_user_id)) -> Response:
    _go_owned_route()


@browser_router.get("/{session_id}/browser/tabs")
async def list_tabs(session_id: str, user_id: str = Depends(get_current_user_id)) -> Response:
    _go_owned_route()


@browser_router.post("/{session_id}/browser/tabs")
async def new_tab(session_id: str, request: Request, user_id: str = Depends(get_current_user_id)) -> Response:
    _go_owned_route()


@browser_router.delete("/{session_id}/browser/tabs/{tab_id}")
async def close_tab(session_id: str, tab_id: str, user_id: str = Depends(get_current_user_id)) -> Response:
    _go_owned_route()


@browser_router.post("/{session_id}/browser/tabs/{tab_id}/{op}")
async def tab_op(session_id: str, tab_id: str, op: str, request: Request, user_id: str = Depends(get_current_user_id)) -> Response:
    _go_owned_route()


@browser_router.post("/{session_id}/browser/manual-control/{op}")
async def manual_control_op(session_id: str, op: str, controller: str = "", user_id: str = Depends(get_current_user_id)) -> Response:
    _go_owned_route()


@router.get("/{session_id}/background-tasks")
async def list_background_tasks(
    session_id: str,
    debug: bool = False,
    user_id: str = Depends(get_current_user_id),
):
    _go_owned_route()


@router.get("/{session_id}/background-tasks/{task_id}")
async def get_background_task(
    session_id: str,
    task_id: str,
    tail: int = 100,
    debug: bool = False,
    user_id: str = Depends(get_current_user_id),
):
    _go_owned_route()


@router.post("/{session_id}/background-tasks/{task_id}/stop")
async def stop_background_task(
    session_id: str,
    task_id: str,
    debug: bool = False,
    user_id: str = Depends(get_current_user_id),
):
    _go_owned_route()


class PhoneDevice(BaseModel):
    id: str
    label: str
    machine_id: str
    os: str
    arch: str | None
    hostname: str | None
    daemon_version: str | None
    created_at: str
    last_seen_at: str | None
    online: bool


class PhoneDeviceList(BaseModel):
    phones: list[PhoneDevice]


@phone_router.get(
    "/api/phone/devices",
    response_model=PhoneDeviceList,
    responses={
        503: {"description": "Phone device storage is unavailable"},
        504: {"description": "Phone device storage query timed out"},
    },
)
async def list_devices(user_id: str = Depends(get_current_user_id)) -> PhoneDeviceList:
    """列出当前账号的 Android 设备及其连接状态。"""
    _go_owned_route()


session_transfer_router = APIRouter(
    prefix="/api/sessions/{session_id}/computers/{computer_ref}/transfers",
    tags=["computers"],
    dependencies=[Depends(get_current_user_id)],
)
daemon_transfer_router = APIRouter(prefix="/api/daemon/transfers", tags=["daemon"])


class CreateTransferRequest(BaseModel):
    direction: str
    remote_path: str
    size: int | None = None
    sha256: str | None = None


class TransferResponse(BaseModel):
    id: str
    direction: str
    remote_path: str
    size: int
    received: int
    state: str
    error: str | None = None
    chunk_size: int = 8 << 20


_TRANSFER_CONTENT_RESPONSES: dict[int | str, dict[str, Any]] = {
    200: {
        "description": "Transfer chunk",
        "content": {"application/octet-stream": {"schema": {"type": "string", "format": "binary"}}},
    },
}

_TRANSFER_CHUNK_BODY = {
    "requestBody": {
        "required": True,
        "content": {"application/octet-stream": {"schema": {"type": "string", "format": "binary"}}},
    },
}


@session_transfer_router.post("")
def create_transfer(session_id: str, computer_ref: str, body: CreateTransferRequest) -> TransferResponse:
    _go_owned_route()


@session_transfer_router.get("/{transfer_id}")
def get_transfer(session_id: str, computer_ref: str, transfer_id: str) -> TransferResponse:
    _go_owned_route()


@session_transfer_router.put("/{transfer_id}/chunk", openapi_extra=_TRANSFER_CHUNK_BODY)
def upload_chunk_from_session(
    session_id: str, computer_ref: str, transfer_id: str, offset: int = Query(...),
) -> TransferResponse:
    _go_owned_route()


@session_transfer_router.get(
    "/{transfer_id}/content", responses=_TRANSFER_CONTENT_RESPONSES, response_class=Response,
)
def download_content_to_session(
    session_id: str, computer_ref: str, transfer_id: str,
    offset: int = Query(0), length: int = Query(8 << 20),
) -> Response:
    _go_owned_route()


@session_transfer_router.post("/{transfer_id}/commit")
def commit_push(session_id: str, computer_ref: str, transfer_id: str) -> TransferResponse:
    _go_owned_route()


@session_transfer_router.delete("/{transfer_id}", status_code=204)
def delete_transfer(session_id: str, computer_ref: str, transfer_id: str) -> None:
    _go_owned_route()


@daemon_transfer_router.put("/{transfer_id}/chunk", openapi_extra=_TRANSFER_CHUNK_BODY)
def upload_chunk_from_daemon(
    transfer_id: str, token: str = Query(...), offset: int = Query(...),
) -> TransferResponse:
    _go_owned_route()


@daemon_transfer_router.get(
    "/{transfer_id}/content", responses=_TRANSFER_CONTENT_RESPONSES, response_class=Response,
)
def download_content_to_daemon(
    transfer_id: str, token: str = Query(...), offset: int = Query(0), length: int = Query(8 << 20),
) -> Response:
    _go_owned_route()


@daemon_transfer_router.get("/{transfer_id}/state")
def transfer_state_for_daemon(transfer_id: str, token: str = Query(...)) -> TransferResponse:
    _go_owned_route()


@daemon_transfer_router.post("/{transfer_id}/complete")
def report_complete(transfer_id: str, token: str = Query(...)) -> TransferResponse:
    _go_owned_route()


@daemon_transfer_router.post("/{transfer_id}/failed")
def report_failure(transfer_id: str, token: str = Query(...), reason: str = Query("")) -> TransferResponse:
    _go_owned_route()

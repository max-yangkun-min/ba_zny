"""会话可以操作哪些远程电脑（REST）。

两类接口口径不同，别混：

- 列表与详情**一律查库**，不做实时探测——电脑离线时也要能照常返回，
  否则智能体连"它离线了"这个结论都拿不到。
- 执行与文件操作走 daemon 的 WebSocket RPC，要求电脑在线，且必须先被本会话启动。

复用 daemon 现成的 RPC，不新增任何 daemon 协议。
"""

from __future__ import annotations

import base64
import uuid

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from blade_agent.host.sandbox.daemon_provider import daemon_native_path
from blade_agent.server import deps
from blade_agent.server.daemon_registry import (
    DaemonDisconnected,
    DaemonRegistry,
    DaemonVersionError,
)
from blade_agent.server.daemon_store import DaemonInstance, DaemonStore
from blade_agent.server.session_computer_store import (
    AmbiguousComputerRef,
    SessionComputerStore,
    SessionComputerView,
    build_views,
    computer_home,
    is_online,
    primary_daemon_id,
    resolve_computer,
    safe_label,
)

from .sessions_helpers import _get_owned_session

# 读方向的天花板是 uvicorn 的 ws_max_size（默认 16 MiB），而 read_file 回的是整块
# base64，膨胀 4/3。12 MB × 4/3 = 16 MB，再留出 JSON 外壳的余量。超了不是这一个请求
# 失败，是整条 daemon 连接被 1009 关掉，智能体只会看到"电脑离线"。
MAX_READ_BYTES = 12 * 1024 * 1024
# 写方向没有这个天花板：Go 侧用 websocket.DefaultDialer，从不调 SetReadLimit。
# 复用既有的 daemon 单文件上限。
MAX_WRITE_BYTES = 32 * 1024 * 1024

DEFAULT_EXEC_TIMEOUT = 120
MAX_EXEC_TIMEOUT = 1800

router = APIRouter(prefix="/api/sessions/{session_id}/computers", tags=["computers"])


class ComputerResponse(BaseModel):
    id: str
    label: str
    hostname: str | None = None
    os: str | None = None
    arch: str | None = None
    home: str | None = None
    workspace: str | None = None
    blade_home: str | None = None
    allowed_paths: list[str] = []
    agent_runtimes: list[dict] = []
    daemon_version: str | None = None
    created_at: str
    last_seen_at: str | None = None
    online: bool
    enabled: bool
    is_primary: bool


class ComputerListResponse(BaseModel):
    computers: list[ComputerResponse]


class SetEnabledRequest(BaseModel):
    enabled: bool


def _to_response(view: SessionComputerView) -> ComputerResponse:
    return ComputerResponse(**view.__dict__)


def _views(
    session_id: str,
    user_id: str,
    daemon_store: DaemonStore,
    computer_store: SessionComputerStore,
    runtime_index,  # noqa: ANN001
) -> list[SessionComputerView]:
    return build_views(
        daemon_store.list_instances(user_id),
        computer_store.links(session_id),
        primary_id=primary_daemon_id(runtime_index.get(session_id)),
    )


def _resolve_or_404(
    instances: list[DaemonInstance], computer_ref: str
) -> DaemonInstance:
    try:
        instance = resolve_computer(instances, computer_ref)
    except AmbiguousComputerRef as exc:
        ids = "、".join(candidate.id for candidate in exc.candidates)
        raise HTTPException(
            409,
            f"有 {len(exc.candidates)} 台电脑都叫「{safe_label(exc.ref)}」，请改用 id 指定：{ids}",
        ) from exc
    if instance is None:
        raise HTTPException(
            404,
            f"找不到电脑「{safe_label(computer_ref)}」，用 blade remote-computer list 看可用的名字，"
            "或用 --json 看 id",
        )
    return instance


@router.get("")
def list_computers(
    session_id: str,
    user_id: str = Depends(deps.get_current_user_id),
    daemon_store: DaemonStore = Depends(deps.get_daemon_store),
    computer_store: SessionComputerStore = Depends(deps.get_session_computer_store),
    runtime_index=Depends(deps.get_session_runtime_index),  # noqa: ANN001
    engine=Depends(deps.get_engine),  # noqa: ANN001
) -> ComputerListResponse:
    _get_owned_session(engine, session_id, user_id)
    views = _views(session_id, user_id, daemon_store, computer_store, runtime_index)
    return ComputerListResponse(computers=[_to_response(view) for view in views])


@router.get("/{computer_ref}")
def get_computer(
    session_id: str,
    computer_ref: str,
    user_id: str = Depends(deps.get_current_user_id),
    daemon_store: DaemonStore = Depends(deps.get_daemon_store),
    computer_store: SessionComputerStore = Depends(deps.get_session_computer_store),
    runtime_index=Depends(deps.get_session_runtime_index),  # noqa: ANN001
    engine=Depends(deps.get_engine),  # noqa: ANN001
) -> ComputerResponse:
    _get_owned_session(engine, session_id, user_id)
    instances = daemon_store.list_instances(user_id)
    instance = _resolve_or_404(instances, computer_ref)
    views = build_views(
        [instance],
        computer_store.links(session_id),
        primary_id=primary_daemon_id(runtime_index.get(session_id)),
    )
    return _to_response(views[0])


@router.put("/{computer_ref}/enabled")
def set_computer_enabled(
    session_id: str,
    computer_ref: str,
    body: SetEnabledRequest,
    user_id: str = Depends(deps.get_current_user_id),
    daemon_store: DaemonStore = Depends(deps.get_daemon_store),
    computer_store: SessionComputerStore = Depends(deps.get_session_computer_store),
    runtime_index=Depends(deps.get_session_runtime_index),  # noqa: ANN001
    engine=Depends(deps.get_engine),  # noqa: ANN001
) -> ComputerResponse:
    """启动或停止一台电脑。只写库，不向远程机器发任何 RPC，离线时也能登记。"""
    _get_owned_session(engine, session_id, user_id)
    instances = daemon_store.list_instances(user_id)
    instance = _resolve_or_404(instances, computer_ref)
    primary_id = primary_daemon_id(runtime_index.get(session_id))

    if not body.enabled and primary_id is not None and instance.id == primary_id:
        raise HTTPException(
            409,
            f"「{safe_label(instance.label)}」是本次会话所在的电脑，"
            "停用它等于拆掉会话自己的工作目录",
        )

    computer_store.set_enabled(session_id, instance.id, user_id, body.enabled)
    views = build_views(
        [instance], computer_store.links(session_id), primary_id=primary_id
    )
    return _to_response(views[0])


# --------------- 执行与文件操作 ---------------
#
# 以下接口都要求电脑在线，且必须先被本会话启动（start）。没启动就能操作的话，
# 用户在界面上取消勾选就等于没收回任何权限。


class ExecRequest(BaseModel):
    command: str
    cwd: str | None = None
    timeout_sec: int | None = None
    env: dict[str, str] | None = None
    execution_id: str | None = None


class ExecResponse(BaseModel):
    output: str = ""
    exit_code: int = 0
    timed_out: bool = False
    execution_id: str
    cwd: str


class PathRequest(BaseModel):
    path: str = ""


class RemoveRequest(BaseModel):
    path: str = ""
    recursive: bool = False


class WriteRequest(BaseModel):
    path: str
    content_base64: str


class MovePairRequest(BaseModel):
    source: str
    target: str


class CopyPairRequest(BaseModel):
    source: str
    target: str
    recursive: bool = False


class DirEntryResponse(BaseModel):
    name: str
    is_dir: bool
    size: int = 0


class ListDirResponse(BaseModel):
    path: str
    entries: list[DirEntryResponse]


class StatResponse(BaseModel):
    path: str
    exists: bool
    is_dir: bool = False
    size: int = 0
    canonical_path: str = ""


class ReadResponse(BaseModel):
    path: str
    size: int
    content_base64: str


class OkResponse(BaseModel):
    ok: bool = True
    path: str = ""


class ReportResponse(BaseModel):
    os: str = ""
    user: str = ""
    hostname: str = ""
    arch: str = ""
    cpu_cores: int = 0
    memory_bytes: int = 0
    locale: str = ""
    timezone: str = ""
    volumes: list[dict] = []
    file_tree: list[dict] = []
    applications: list[str] = []
    sections: dict[str, dict] = {}
    warnings: list[str] = []


def _anchor(instance: DaemonInstance, path: str) -> str:
    """把相对路径钉到那台电脑的用户主目录上。

    绝对路径原样透传。用主目录而不是 daemon 的 workspace 当锚点：后者是用户当初在哪个
    目录敲的 `blade daemon connect`，推算不出来；主目录稳定可预期，`info` 也会摊给智能体。
    """
    text = (path or "").strip()
    home = computer_home(instance) or (instance.workspace or "")
    if not text or text == ".":
        return home
    if text.startswith("~/"):
        text = text[2:]
    elif text == "~":
        return home
    is_absolute = text.startswith("/") or (len(text) > 2 and text[1] == ":")
    if is_absolute:
        return text
    if not home:
        raise HTTPException(409, "这台电脑没有上报主目录，请用绝对路径")
    return daemon_native_path(home, *[p for p in text.replace("\\", "/").split("/") if p])


async def _rpc(
    registry: DaemonRegistry,
    instance: DaemonInstance,
    method: str,
    params: dict,
    *,
    timeout: float = 60,
) -> dict:
    """转发一次 daemon RPC，把断线和版本过低翻译成可读的中文错误。"""
    try:
        response = await registry.send_request(instance.id, method, params, timeout=timeout)
    except DaemonVersionError as exc:
        raise HTTPException(409, str(exc)) from exc
    except DaemonDisconnected as exc:
        raise HTTPException(
            409, f"电脑「{safe_label(instance.label)}」已断开：{exc}"
        ) from exc
    if not response.get("ok", False):
        raise HTTPException(400, str(response.get("error") or "远程操作失败"))
    result = response.get("result")
    return result if isinstance(result, dict) else {"result": result}


async def _stat(
    registry: DaemonRegistry, instance: DaemonInstance, native_path: str
) -> dict:
    # path_info 不认 agent_access，所以它受电脑的可访问根目录约束。
    return await _rpc(
        registry, instance, "path_info", {"path": native_path}, timeout=30
    )


def _operable(
    session_id: str,
    computer_ref: str,
    user_id: str,
    engine,  # noqa: ANN001
    daemon_store: DaemonStore,
    computer_store: SessionComputerStore,
    runtime_index,  # noqa: ANN001
) -> DaemonInstance:
    """能对这台电脑动手的三个前提：会话是本人的、电脑已启动、电脑在线。"""
    _get_owned_session(engine, session_id, user_id)
    instances = daemon_store.list_instances(user_id)
    instance = _resolve_or_404(instances, computer_ref)

    primary_id = primary_daemon_id(runtime_index.get(session_id))
    enabled = instance.id == primary_id or computer_store.is_enabled(
        session_id, instance.id
    )
    if not enabled:
        raise HTTPException(
            403,
            f"电脑「{safe_label(instance.label)}」尚未在本次对话中启动，"
            "先运行 blade remote-computer start",
        )
    if not is_online(instance.last_seen_at):
        raise HTTPException(409, f"电脑「{safe_label(instance.label)}」当前离线")
    return instance


def _operable_dep(
    session_id: str,
    computer_ref: str,
    user_id: str = Depends(deps.get_current_user_id),
    daemon_store: DaemonStore = Depends(deps.get_daemon_store),
    computer_store: SessionComputerStore = Depends(deps.get_session_computer_store),
    runtime_index=Depends(deps.get_session_runtime_index),  # noqa: ANN001
    engine=Depends(deps.get_engine),  # noqa: ANN001
) -> DaemonInstance:
    return _operable(
        session_id, computer_ref, user_id, engine, daemon_store, computer_store, runtime_index
    )


@router.post("/{computer_ref}/report", response_model=ReportResponse)
async def report_computer(
    instance: DaemonInstance = Depends(_operable_dep),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> ReportResponse:
    """显式采集一次机器摘要；连接握手和列表接口不会触发采集。"""
    result = await _rpc(registry, instance, "report", {}, timeout=15)
    return ReportResponse(**result)


@router.post("/{computer_ref}/exec")
async def exec_command(
    body: ExecRequest,
    instance: DaemonInstance = Depends(_operable_dep),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> ExecResponse:
    """在这台电脑上跑一条命令。不传 cwd 时落在它的用户主目录。"""
    command = body.command.strip()
    if not command:
        raise HTTPException(400, "命令不能为空")
    timeout = body.timeout_sec or DEFAULT_EXEC_TIMEOUT
    if timeout <= 0 or timeout > MAX_EXEC_TIMEOUT:
        raise HTTPException(400, f"超时必须在 1 到 {MAX_EXEC_TIMEOUT} 秒之间")

    cwd = _anchor(instance, body.cwd or "")
    execution_id = (body.execution_id or "").strip() or uuid.uuid4().hex

    # prepare → execute 两段式和 DaemonSandboxProvider 一致：先登记再执行，
    # 这样取消请求即使赶在执行开始之前到达也能生效。
    await _rpc(
        registry, instance, "prepare_execution", {"execution_id": execution_id}, timeout=15
    )
    result = await _rpc(
        registry,
        instance,
        "execute_command",
        {
            "execution_id": execution_id,
            "command": command,
            "cwd": cwd,
            "agent_access": True,
            "timeout_sec": timeout,
            "env": body.env or {},
        },
        timeout=timeout + 15,
    )
    return ExecResponse(
        output=str(result.get("output") or ""),
        exit_code=int(result.get("exit_code") or 0),
        timed_out=bool(result.get("timed_out")),
        execution_id=execution_id,
        cwd=cwd,
    )


@router.delete("/{computer_ref}/exec/{execution_id}")
async def cancel_exec(
    execution_id: str,
    instance: DaemonInstance = Depends(_operable_dep),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> OkResponse:
    result = await _rpc(
        registry,
        instance,
        "cancel_execution",
        {"execution_id": execution_id, "prepare_pending": True},
        timeout=15,
    )
    return OkResponse(ok=bool(result.get("cancelled")))


@router.post("/{computer_ref}/fs/list")
async def list_directory(
    body: PathRequest,
    instance: DaemonInstance = Depends(_operable_dep),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> ListDirResponse:
    native = _anchor(instance, body.path)
    result = await _rpc(
        registry, instance, "list_dir", {"path": native, "agent_access": True}, timeout=30
    )
    rows = result.get("result") if isinstance(result.get("result"), list) else result.get("entries")
    entries = rows if isinstance(rows, list) else []
    return ListDirResponse(
        path=native,
        entries=[
            DirEntryResponse(
                name=str(row.get("name") or ""),
                is_dir=bool(row.get("is_dir")),
                size=int(row.get("size") or 0),
            )
            for row in entries
            if isinstance(row, dict)
        ],
    )


@router.post("/{computer_ref}/fs/stat")
async def stat_path(
    body: PathRequest,
    instance: DaemonInstance = Depends(_operable_dep),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> StatResponse:
    native = _anchor(instance, body.path)
    info = await _stat(registry, instance, native)
    return StatResponse(
        path=native,
        exists=bool(info.get("exists")),
        is_dir=bool(info.get("is_dir")),
        size=int(info.get("size") or 0),
        canonical_path=str(info.get("canonical_path") or ""),
    )


@router.post("/{computer_ref}/fs/read")
async def read_file(
    body: PathRequest,
    instance: DaemonInstance = Depends(_operable_dep),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> ReadResponse:
    native = _anchor(instance, body.path)
    # 先问大小再决定取不取：超限的文件一旦真的读回来，撑爆的是整条 daemon 连接。
    info = await _stat(registry, instance, native)
    if not info.get("exists"):
        raise HTTPException(404, "文件不存在")
    if info.get("is_dir"):
        raise HTTPException(400, "这是一个目录，不是文件")
    size = int(info.get("size") or 0)
    if size > MAX_READ_BYTES:
        raise HTTPException(
            413,
            f"文件 {size // (1024 * 1024)} MB，超过 {MAX_READ_BYTES // (1024 * 1024)} MB "
            "的读取上限。在那台电脑上就地处理（比如先切出需要的部分）再取回来。",
        )
    result = await _rpc(
        registry,
        instance,
        "read_file",
        {"path": native, "agent_access": True, "max_bytes": MAX_READ_BYTES},
        timeout=120,
    )
    return ReadResponse(
        path=native,
        size=size,
        content_base64=str(result.get("content_base64") or ""),
    )


@router.post("/{computer_ref}/fs/write")
async def write_file(
    body: WriteRequest,
    instance: DaemonInstance = Depends(_operable_dep),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> OkResponse:
    native = _anchor(instance, body.path)
    try:
        raw = base64.b64decode(body.content_base64 or "", validate=True)
    except ValueError as exc:
        raise HTTPException(400, "content_base64 不是合法的 base64") from exc
    if len(raw) > MAX_WRITE_BYTES:
        raise HTTPException(
            413, f"内容超过 {MAX_WRITE_BYTES // (1024 * 1024)} MB 的写入上限"
        )
    await _rpc(
        registry,
        instance,
        "write_file",
        {
            "path": native,
            "agent_access": True,
            "content_base64": base64.b64encode(raw).decode("ascii"),
        },
        timeout=120,
    )
    return OkResponse(path=native)


@router.post("/{computer_ref}/fs/mkdir")
async def make_directory(
    body: PathRequest,
    instance: DaemonInstance = Depends(_operable_dep),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> OkResponse:
    native = _anchor(instance, body.path)
    await _rpc(
        registry,
        instance,
        "create_directory",
        {"path": native, "exclusive": False},
        timeout=30,
    )
    return OkResponse(path=native)


@router.post("/{computer_ref}/fs/remove")
async def remove_path(
    body: RemoveRequest,
    instance: DaemonInstance = Depends(_operable_dep),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> OkResponse:
    native = _anchor(instance, body.path)
    info = await _stat(registry, instance, native)
    if not info.get("exists"):
        raise HTTPException(404, "路径不存在")
    if info.get("is_dir") and not body.recursive:
        raise HTTPException(400, "这是一个目录，要连同内容一起删请加 --recursive")
    method = "remove_directory" if info.get("is_dir") else "remove_path"
    await _rpc(registry, instance, method, {"path": native}, timeout=60)
    return OkResponse(path=native)


@router.post("/{computer_ref}/fs/move")
async def move_path(
    body: MovePairRequest,
    instance: DaemonInstance = Depends(_operable_dep),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> OkResponse:
    target = _anchor(instance, body.target)
    await _rpc(
        registry,
        instance,
        "rename_path",
        {"source": _anchor(instance, body.source), "target": target},
        timeout=60,
    )
    return OkResponse(path=target)


@router.post("/{computer_ref}/fs/copy")
async def copy_path(
    body: CopyPairRequest,
    instance: DaemonInstance = Depends(_operable_dep),
    registry: DaemonRegistry = Depends(deps.get_daemon_registry),
) -> OkResponse:
    source = _anchor(instance, body.source)
    target = _anchor(instance, body.target)
    method = "copy_directory" if body.recursive else "copy_path"
    await _rpc(
        registry, instance, method, {"source": source, "target": target}, timeout=300
    )
    return OkResponse(path=target)

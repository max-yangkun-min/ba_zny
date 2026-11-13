"""blade-sandbox 的异步 gRPC 客户端——SandboxServiceProvider 依赖它执行命令、读写
文件、管理生命周期、同步内置 skill。跟 blade-os 那份 Python client 不是同一份代码
（那边只用 Telemetry/Lifecycle 两个 service），这里要用全部 4 个：Lifecycle/Exec/
File/Skill。

组织内 Python 侧第一次引入 gRPC 是在 blade-os，这是第二次——blade-agent host 层本身
是 asyncio 的，用 grpc.aio 而不是同步 grpc（blade-os 那边是同步 FastAPI 路由，用同步
grpc 客户端）。
"""

from __future__ import annotations

import asyncio
import shlex
import sys
import uuid
from collections.abc import AsyncIterator, Callable, Mapping, Sequence
from pathlib import Path

import grpc

# grpc_tools.protoc 生成的代码用 "from api.types.v1 import sandbox_pb2" 这种顶层包名
# 绝对 import，要把 pb 根目录塞进 sys.path 才能解析——protobuf Python codegen 的已知
#限制，跟 blade-os 那边用的是同一个 workaround。改了 .proto 后用
# _blade_sandbox_pb/regenerate.sh 重新生成，不要手改 _blade_sandbox_pb/ 下的文件。
_PB_ROOT = Path(__file__).resolve().parent / "_blade_sandbox_pb"
if str(_PB_ROOT) not in sys.path:
    sys.path.insert(0, str(_PB_ROOT))

# 依赖顺序必须是 timestamp_pb2 → sandbox_pb2 → 其余四个 service 的 pb2——真机
# 复现过的真实故障：这台机器上装的 protobuf 版本（6.33.5）生成的 _pb2.py 是
# "精简 gencode" 风格（文件头写着 "NO CHECKED-IN PROTOBUF GENCODE"），不像旧版
# codegen 那样在生成文件里显式 `import` 依赖的 proto 模块——sandbox.proto 依赖
# google/protobuf/timestamp.proto（SandboxDetail.created_at 字段），
# lifecycle/exec/skill 三个 service 的 proto 又依赖 sandbox.proto（用到
# SkillRef），但它们各自的 AddSerializedFile 只按文件名核对依赖"是否已经在
# descriptor pool 里"，不会自己触发依赖导入。谁排在依赖它的模块后面导入，
# 就会在那个模块被导入的瞬间因为依赖还没注册而抛
# TypeError("Depends on file '...', but it has not been loaded")。这个环境
# 差异在旧版 protobuf 下不会暴露（旧版 codegen 会自己 import 依赖），本机某次
# 交互式测试用的是另一个 protobuf 版本，没能提前发现，直到真机部署到装
# protobuf 6.33.5 的镜像里才复现。
from google.protobuf import timestamp_pb2  # noqa: E402,F401
from api.types.v1 import sandbox_pb2  # noqa: E402
from api.services.exec.v1 import exec_pb2, exec_pb2_grpc  # noqa: E402
from api.services.file.v1 import file_pb2, file_pb2_grpc  # noqa: E402
from api.services.lifecycle.v1 import lifecycle_pb2, lifecycle_pb2_grpc  # noqa: E402
from api.services.skill.v1 import skill_pb2, skill_pb2_grpc  # noqa: E402

_LIFECYCLE_TIMEOUT = 60.0
_QUICK_TIMEOUT = 15.0

# BSS >= beta.20 覆盖一个已存在的文件时先读它的元数据，文件落在 bind 挂载的用户目录
# 里就会失败并返回这条信息；同一个路径的 Stat / ReadFile 都正常。只按错误内容判定，
# 其他 WriteFile 失败仍然照常抛出。
_OVERWRITE_METADATA_ERROR = "read file metadata failed"


def _overwrite_needs_removal(error: grpc.aio.AioRpcError) -> bool:
    return _OVERWRITE_METADATA_ERROR in (error.details() or "")


def _skill_refs(skills: Sequence[tuple[str, str]] | None) -> list[sandbox_pb2.SkillRef]:
    return [sandbox_pb2.SkillRef(skill_id=sid, version=ver) for sid, ver in (skills or [])]


class BladeSandboxGrpcClient:
    """一个 (target, token) 对应一个 channel——同一台 blade-sandbox 主机上的全部沙盒
    共用一个 channel，不是每个沙盒各建一个连接。
    """

    def __init__(self, target: str, token: str) -> None:
        self._target = target
        self._token = token
        self._channel: grpc.aio.Channel | None = None
        self._channel_loop: asyncio.AbstractEventLoop | None = None

    @property
    def runner_route(self) -> dict[str, str]:
        """Memory-only transport handoff; never persist this credential in run history."""
        return {"grpcEndpoint": self._target, "serviceToken": self._token}

    def _get_channel(self) -> grpc.aio.Channel:
        if self._channel is None:
            self._channel = grpc.aio.insecure_channel(self._target, options=(("grpc.enable_http_proxy", 0),))
            self._channel_loop = asyncio.get_running_loop()
        return self._channel

    def _metadata(self) -> list[tuple[str, str]]:
        return [("authorization", f"Bearer {self._token}")] if self._token else []

    async def close(self) -> None:
        # Cached runtimes can be invalidated by a placement query in a worker thread.
        # grpc.aio channels belong to the loop that first used them.
        owner = self._channel_loop
        if owner is not None and owner.is_running() and owner is not asyncio.get_running_loop():
            await asyncio.wrap_future(asyncio.run_coroutine_threadsafe(self.close(), owner))
            return
        channel = self._channel
        self._channel = None
        self._channel_loop = None
        if channel is not None:
            await channel.close()


    async def lookup(self, *, user_id: str, sandbox_type: str = "", expected_container_id: str = "", task_id: str = "") -> lifecycle_pb2.EnsureRunningResponse:
        stub = lifecycle_pb2_grpc.LifecycleServiceStub(self._get_channel())
        return await stub.Lookup(
            lifecycle_pb2.EnsureRunningRequest(user_id=user_id, sandbox_type=sandbox_type, expected_container_id=expected_container_id, task_id=task_id),
            metadata=self._metadata(), timeout=_QUICK_TIMEOUT,
        )

    async def ensure_running(
        self,
        *,
        user_id: str,
        image_tag: str = "",
        builtin_skill_version: str = "",
        skills: Sequence[tuple[str, str]] | None = None,
        sandbox_type: str = "",
        app_ports: Sequence[int] | None = None,
    ) -> lifecycle_pb2.EnsureRunningResponse:
        stub = lifecycle_pb2_grpc.LifecycleServiceStub(self._get_channel())
        return await stub.EnsureRunning(
            lifecycle_pb2.EnsureRunningRequest(
                user_id=user_id,
                image_tag=image_tag,
                builtin_skill_version=builtin_skill_version,
                skills=_skill_refs(skills),
                sandbox_type=sandbox_type,
                app_ports=app_ports or (),
            ),
            metadata=self._metadata(),
            timeout=_LIFECYCLE_TIMEOUT,
        )

    async def ensure_temporary(
        self,
        *,
        user_id: str,
        task_id: str,
        image_tag: str = "",
        builtin_skill_version: str = "",
        skills: Sequence[tuple[str, str]] | None = None,
    ) -> lifecycle_pb2.EnsureRunningResponse:
        stub = lifecycle_pb2_grpc.LifecycleServiceStub(self._get_channel())
        return await stub.EnsureTemporary(
            lifecycle_pb2.EnsureTemporaryRequest(
                user_id=user_id,
                task_id=task_id,
                image_tag=image_tag,
                builtin_skill_version=builtin_skill_version,
                skills=_skill_refs(skills),
            ),
            metadata=self._metadata(),
            timeout=_LIFECYCLE_TIMEOUT,
        )

    async def remove_temporary(self, *, user_id: str, task_id: str, expected_container_id: str) -> bool:
        stub = lifecycle_pb2_grpc.LifecycleServiceStub(self._get_channel())
        response = await stub.RemoveTemporary(
            lifecycle_pb2.RemoveTemporaryRequest(user_id=user_id, task_id=task_id, expected_container_id=expected_container_id),
            metadata=self._metadata(),
            timeout=_LIFECYCLE_TIMEOUT,
        )
        return response.removed

    async def reset(
        self, user_id: str, *, confirmed: bool, sandbox_type: str = ""
    ) -> lifecycle_pb2.ResetResponse:
        stub = lifecycle_pb2_grpc.LifecycleServiceStub(self._get_channel())
        return await stub.Reset(
            lifecycle_pb2.ResetRequest(user_id=user_id, confirmed=confirmed, sandbox_type=sandbox_type),
            metadata=self._metadata(),
            timeout=_LIFECYCLE_TIMEOUT,
        )

    async def restart(self, user_id: str, *, sandbox_type: str = "") -> lifecycle_pb2.RestartResponse:
        stub = lifecycle_pb2_grpc.LifecycleServiceStub(self._get_channel())
        return await stub.Restart(
            lifecycle_pb2.RestartRequest(user_id=user_id, sandbox_type=sandbox_type),
            metadata=self._metadata(),
            timeout=_LIFECYCLE_TIMEOUT,
        )

    async def upgrade(
        self, user_id: str, target_image_tag: str, *, sandbox_type: str = ""
    ) -> lifecycle_pb2.UpgradeResponse:
        stub = lifecycle_pb2_grpc.LifecycleServiceStub(self._get_channel())
        return await stub.Upgrade(
            lifecycle_pb2.UpgradeRequest(
                user_id=user_id, target_image_tag=target_image_tag, sandbox_type=sandbox_type
            ),
            metadata=self._metadata(),
            timeout=_LIFECYCLE_TIMEOUT,
        )

    async def get_upgrade_status(
        self, user_id: str, *, sandbox_type: str = ""
    ) -> lifecycle_pb2.GetUpgradeStatusResponse:
        stub = lifecycle_pb2_grpc.LifecycleServiceStub(self._get_channel())
        return await stub.GetUpgradeStatus(
            lifecycle_pb2.GetUpgradeStatusRequest(user_id=user_id, sandbox_type=sandbox_type),
            metadata=self._metadata(),
            timeout=_QUICK_TIMEOUT,
        )


    async def exec_start(
        self, container_id: str, cmd: Sequence[str], *, terminal: bool = False,
        env: Mapping[str, str] | None = None,
    ) -> str:
        stub = exec_pb2_grpc.ExecServiceStub(self._get_channel())
        resp = await stub.Start(
            exec_pb2.StartRequest(
                container_id=container_id, cmd=list(cmd), terminal=terminal, env=dict(env or {}),
            ),
            metadata=self._metadata(),
            timeout=_QUICK_TIMEOUT,
        )
        return resp.exec_id

    async def exec_send_input(self, exec_id: str, data: bytes) -> None:
        stub = exec_pb2_grpc.ExecServiceStub(self._get_channel())
        await stub.SendInput(
            exec_pb2.SendInputRequest(exec_id=exec_id, data=data),
            metadata=self._metadata(),
            timeout=_QUICK_TIMEOUT,
        )

    async def exec_signal(self, exec_id: str, signal: str) -> None:
        stub = exec_pb2_grpc.ExecServiceStub(self._get_channel())
        await stub.Signal(
            exec_pb2.SignalRequest(exec_id=exec_id, signal=signal),
            metadata=self._metadata(),
            timeout=_QUICK_TIMEOUT,
        )

    def exec_attach(self, exec_id: str) -> AsyncIterator[exec_pb2.ExecOutputChunk]:
        stub = exec_pb2_grpc.ExecServiceStub(self._get_channel())
        return stub.Attach(exec_pb2.AttachRequest(exec_id=exec_id), metadata=self._metadata())

    async def run_command(
        self,
        container_id: str,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None = None,
    ) -> exec_pb2.RunCommandResponse:
        """一次性执行 + 等结果的快路径——服务端配了 file-daemon 时直接走
        daemon 的 execute_command（原本 blade-agent 自己就是这样用的），比
        Start+Attach 走 docker exec 快一个数量级（实测 ~7ms vs ~50ms）。
        ``daemon_available=False`` 时其余字段无意义，调用方要退化到 Start+Attach，
        这不是错误；gRPC 层面抛错则说明 daemon 已经开始执行但失败了，不能重放。
        """
        stub = exec_pb2_grpc.ExecServiceStub(self._get_channel())
        return await stub.RunCommand(
            exec_pb2.RunCommandRequest(
                container_id=container_id,
                command=command,
                cwd=cwd,
                timeout_sec=timeout,
                env=dict(env or {}),
            ),
            metadata=self._metadata(),
            timeout=timeout + 10.0,
        )


    async def file_stat(self, container_id: str, path: str) -> file_pb2.StatResponse:
        stub = file_pb2_grpc.FileServiceStub(self._get_channel())
        return await stub.Stat(
            file_pb2.StatRequest(container_id=container_id, path=path),
            metadata=self._metadata(),
            timeout=_QUICK_TIMEOUT,
        )

    async def file_read(
        self, container_id: str, path: str, *, max_bytes: int | None = None
    ) -> bytes:
        if max_bytes is not None and max_bytes <= 0:
            raise ValueError("文件读取上限必须为正数")
        stub = file_pb2_grpc.FileServiceStub(self._get_channel())
        chunks: list[bytes] = []
        total_bytes = 0
        async for chunk in stub.ReadFile(
            file_pb2.ReadFileRequest(container_id=container_id, path=path),
            metadata=self._metadata(),
        ):
            total_bytes += len(chunk.data)
            if max_bytes is not None and total_bytes > max_bytes:
                raise ValueError("文件超过读取大小上限")
            chunks.append(chunk.data)
        return b"".join(chunks)

    async def file_write(
        self, container_id: str, path: str, data: bytes, *, chunk_size: int = 1 << 20
    ) -> int:
        """真机测出来的真实故障：以前这里不管 data 多大都塞进单个 WriteFileChunk，
        browserd 二进制（6.8MB）一发就撞上 gRPC 默认 4MB 接收上限，
        RESOURCE_EXHAUSTED。file.proto 已经把 WriteFile 设计成 client-streaming
        （"第一条消息带 container_id/path，后续消息只带 data"），只是这里一直没
        真的按分片发，等于放着一个能用的分片协议不用。1MB 分片对齐
        SkillService.PushBuiltinSkills 已经在用的同一个粒度。
        """
        stub = file_pb2_grpc.FileServiceStub(self._get_channel())

        def _stream(target: str = path) -> AsyncIterator[file_pb2.WriteFileChunk]:
            async def _chunks() -> AsyncIterator[file_pb2.WriteFileChunk]:
                if not data:
                    yield file_pb2.WriteFileChunk(container_id=container_id, path=target)
                    return
                for offset in range(0, len(data), chunk_size):
                    piece = data[offset : offset + chunk_size]
                    if offset == 0:
                        yield file_pb2.WriteFileChunk(
                            container_id=container_id, path=target, data=piece
                        )
                    else:
                        yield file_pb2.WriteFileChunk(data=piece)

            return _chunks()

        try:
            resp = await stub.WriteFile(
                _stream(), metadata=self._metadata(), timeout=_LIFECYCLE_TIMEOUT
            )
            return resp.bytes_written
        except grpc.aio.AioRpcError as error:
            if not _overwrite_needs_removal(error):
                raise
            # BSS >= beta.20 覆盖写入时先读目标文件元数据，遇到落在 bind 挂载用户目录
            # 里的已存在文件会失败（read file metadata failed）；同一路径的 Stat/ReadFile
            # 都正常，新建文件也正常。改走"写临时文件 + 原子 rename"：
            # - 原文件在 rename 之前一直存在，重试失败不会丢数据
            # - 符号链接先解析到真实目标再替换，链接本身和指向都不变
            # - 旧权限先记下来，rename 前恢复到临时文件上
            await self._replace_via_temp_file(container_id, path, _stream)
            return len(data)

    async def _replace_via_temp_file(
        self,
        container_id: str,
        path: str,
        stream: Callable[[str], AsyncIterator[file_pb2.WriteFileChunk]],
    ) -> None:
        """Replace one file through a temp file plus an atomic rename.

        ``stream(target)`` must yield a fresh write stream for the given path,
        because a failed client-streaming call cannot be replayed.
        """
        target = await self._resolve_write_target(container_id, path)
        # 每次写入用独立临时名：并发写同一个文件时不会撞上对方的半成品，
        # 清理也不会删掉对方正在上传的内容；同目录内 rename 仍然是原子的。
        temporary = f"{target}.blade-write-tmp-{uuid.uuid4().hex[:8]}"
        mode = await self._existing_mode(container_id, target)
        stub = file_pb2_grpc.FileServiceStub(self._get_channel())
        try:
            await stub.WriteFile(
                stream(temporary), metadata=self._metadata(), timeout=_LIFECYCLE_TIMEOUT
            )
            if mode is not None:
                code, output = await self._exec_shell(
                    container_id, f"chmod {mode:o} {shlex.quote(temporary)}"
                )
                if code != 0:
                    raise RuntimeError(
                        f"无法恢复临时文件权限: {output.decode(errors='replace').strip()}"
                    )
            code, output = await self._exec_shell(
                container_id,
                f"mv -f {shlex.quote(temporary)} {shlex.quote(target)}",
            )
            if code != 0:
                raise RuntimeError(
                    f"无法替换目标文件: {output.decode(errors='replace').strip()}"
                )
        except BaseException:
            # 目标文件仍然是旧的，清掉半成品即可。
            await asyncio.shield(
                self._exec_shell(container_id, f"rm -f {shlex.quote(temporary)}")
            )
            raise

    async def _resolve_write_target(self, container_id: str, path: str) -> str:
        """Follow an existing symlink so the link itself survives the replace."""
        code, output = await self._exec_shell(
            container_id, f"readlink -f -- {shlex.quote(path)}"
        )
        resolved = output.decode(errors="replace").strip()
        return resolved if code == 0 and resolved else path

    async def _exec_shell(self, container_id: str, command: str) -> tuple[int, bytes]:
        """Run one shell command through exec and return (exit code, output).

        FileService has no delete RPC, and the daemon fast path is not available
        on every host (BSS reports ``daemon_available=False`` when it has none),
        so Start/Attach is the only path that works everywhere.
        """
        exec_id = await self.exec_start(container_id, ["/bin/sh", "-lc", command])
        output = bytearray()
        async with asyncio.timeout(_QUICK_TIMEOUT):
            async for chunk in self.exec_attach(exec_id):
                output.extend(chunk.stdout or b"")
                output.extend(chunk.stderr or b"")
                if chunk.closed:
                    return chunk.exit_code, bytes(output)
        return 1, bytes(output)

    async def _existing_mode(self, container_id: str, path: str) -> int | None:
        """Numeric permission bits of an existing file, or None when unreadable."""
        code, output = await self._exec_shell(
            container_id, f"stat -c '%a' -- {shlex.quote(path)}"
        )
        if code != 0:
            return None
        try:
            return int(output.decode().strip(), 8)
        except ValueError:
            return None

    async def file_list(self, container_id: str, path: str) -> list[file_pb2.FileEntry]:
        stub = file_pb2_grpc.FileServiceStub(self._get_channel())
        resp = await stub.List(
            file_pb2.ListRequest(container_id=container_id, path=path),
            metadata=self._metadata(),
            timeout=_QUICK_TIMEOUT,
        )
        return list(resp.entries)

    async def file_mkdir(self, container_id: str, path: str) -> None:
        stub = file_pb2_grpc.FileServiceStub(self._get_channel())
        await stub.Mkdir(
            file_pb2.MkdirRequest(container_id=container_id, path=path),
            metadata=self._metadata(),
            timeout=_QUICK_TIMEOUT,
        )


    async def reconcile_builtin_skills(
        self, fingerprint: str
    ) -> skill_pb2.ReconcileBuiltinSkillsResponse:
        stub = skill_pb2_grpc.SkillServiceStub(self._get_channel())
        return await stub.ReconcileBuiltinSkills(
            skill_pb2.ReconcileBuiltinSkillsRequest(fingerprint=fingerprint),
            metadata=self._metadata(),
            timeout=_QUICK_TIMEOUT,
        )

    async def push_builtin_skills(
        self, tar_data: bytes, fingerprint: str, *, chunk_size: int = 1 << 20
    ) -> skill_pb2.PushBuiltinSkillsResponse:
        stub = skill_pb2_grpc.SkillServiceStub(self._get_channel())

        async def _chunks() -> AsyncIterator[skill_pb2.PushBuiltinSkillsChunk]:
            if not tar_data:
                yield skill_pb2.PushBuiltinSkillsChunk(fingerprint=fingerprint)
                return
            for offset in range(0, len(tar_data), chunk_size):
                piece = tar_data[offset : offset + chunk_size]
                is_last = offset + chunk_size >= len(tar_data)
                yield skill_pb2.PushBuiltinSkillsChunk(
                    tar_data=piece, fingerprint=fingerprint if is_last else ""
                )

        return await stub.PushBuiltinSkills(
            _chunks(), metadata=self._metadata(), timeout=_LIFECYCLE_TIMEOUT
        )

    async def ensure_session_skills(
        self, session_id: str, skills: Sequence[tuple[str, str]] | None
    ) -> skill_pb2.EnsureSessionSkillsResponse:
        stub = skill_pb2_grpc.SkillServiceStub(self._get_channel())
        return await stub.EnsureSessionSkills(
            skill_pb2.EnsureSessionSkillsRequest(session_id=session_id, skills=_skill_refs(skills)),
            metadata=self._metadata(),
            timeout=_LIFECYCLE_TIMEOUT,
        )

    async def reconcile_session_skills(
        self, user_id: str, session_id: str, fingerprint: str
    ) -> skill_pb2.ReconcileSessionSkillsResponse:
        stub = skill_pb2_grpc.SkillServiceStub(self._get_channel())
        return await stub.ReconcileSessionSkills(
            skill_pb2.ReconcileSessionSkillsRequest(
                user_id=user_id, session_id=session_id, fingerprint=fingerprint
            ),
            metadata=self._metadata(),
            timeout=_QUICK_TIMEOUT,
        )

    async def push_session_skills(
        self, user_id: str, session_id: str, tar_data: bytes, fingerprint: str,
        *, chunk_size: int = 1 << 20,
    ) -> skill_pb2.PushSessionSkillsResponse:
        stub = skill_pb2_grpc.SkillServiceStub(self._get_channel())

        async def _chunks() -> AsyncIterator[skill_pb2.PushSessionSkillsChunk]:
            for offset in range(0, max(len(tar_data), 1), chunk_size):
                piece = tar_data[offset : offset + chunk_size]
                is_last = offset + chunk_size >= len(tar_data)
                yield skill_pb2.PushSessionSkillsChunk(
                    user_id=user_id, session_id=session_id, tar_data=piece,
                    fingerprint=fingerprint if is_last else "",
                )

        return await stub.PushSessionSkills(
            _chunks(), metadata=self._metadata(), timeout=_LIFECYCLE_TIMEOUT
        )

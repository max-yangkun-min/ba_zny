"""Daemon-backed file access for sessions whose workspace lives on a desktop."""

from __future__ import annotations

import asyncio
import base64
import binascii
from dataclasses import dataclass
from pathlib import PurePosixPath, PureWindowsPath
from typing import Any

from fastapi import HTTPException

from blade_agent.host.sessions import is_daemon_backed

from ..deps import get_engine, get_session_runtime_index
from ._agent_board_runtime_binding import (
    ProjectRuntime,
    _daemon_runtime,
    daemon_request,
)
from .sessions_helpers import _get_readable_session

MAX_DAEMON_RPC_FILE_SIZE = 32 * 1024 * 1024
_BASE64_DECODE_CHUNK_SIZE = 256 * 1024  # Must be divisible by four.


async def _decode_daemon_base64(encoded: str) -> bytes:
    chunks: list[bytes] = []
    for offset in range(0, len(encoded), _BASE64_DECODE_CHUNK_SIZE):
        part = encoded[offset : offset + _BASE64_DECODE_CHUNK_SIZE]
        if offset + _BASE64_DECODE_CHUNK_SIZE < len(encoded) and "=" in part:
            raise binascii.Error("Excess data after padding")
        chunks.append(
            base64.b64decode(
                part,
                validate=True,
            )
        )
        if offset + _BASE64_DECODE_CHUNK_SIZE < len(encoded):
            await asyncio.sleep(0)
    return b"".join(chunks)


def daemon_rpc_file_size_limit() -> int:
    return MAX_DAEMON_RPC_FILE_SIZE


async def read_daemon_upload_content(
    upload: Any,
    *,
    max_size: int | None = None,
) -> tuple[bytes, bool]:
    """Read one RPC-sized upload without ever buffering past the limit."""
    limit = daemon_rpc_file_size_limit() if max_size is None else max_size
    content = bytearray()
    while True:
        chunk = await upload.read(1024 * 1024)
        if not chunk:
            return bytes(content), False
        content.extend(chunk)
        if len(content) > limit:
            while await upload.read(1024 * 1024):
                pass
            return b"", True


async def read_daemon_file(
    runtime: ProjectRuntime,
    *,
    root: str,
    path: str,
    max_size: int | None = None,
) -> bytes:
    """Read one daemon file within the symmetric RPC size boundary."""
    info = await daemon_request(
        runtime,
        "path_info",
        {"path": path, "root": root},
    )
    if not isinstance(info, dict) or not info.get("exists"):
        raise HTTPException(404, "文件不存在")
    if info.get("is_dir"):
        raise HTTPException(400, "目标路径不是文件")
    size = int(info.get("size") or 0)
    limit = (
        daemon_rpc_file_size_limit()
        if max_size is None
        else min(max_size, daemon_rpc_file_size_limit())
    )
    if size > limit:
        raise HTTPException(
            413,
            (
                f"文件超过 daemon 单文件 {limit // (1024 * 1024)} MB 限制"
                if max_size is None
                else f"文件超过 {limit // (1024 * 1024)} MB 展示限制"
            ),
        )
    result = await daemon_request(
        runtime,
        "read_file",
        {"path": path, "root": root, "max_bytes": limit},
    )
    encoded = (
        str(result.get("content_base64") or "")
        if isinstance(result, dict)
        else ""
    )
    try:
        return await _decode_daemon_base64(encoded)
    except (ValueError, binascii.Error) as exc:
        raise HTTPException(502, "daemon 返回了无效文件内容") from exc


@dataclass(frozen=True)
class DaemonSessionFiles:
    runtime: ProjectRuntime
    root: str

    @property
    def path_type(self) -> type[PurePosixPath] | type[PureWindowsPath]:
        if (self.runtime.daemon_os or "").lower().startswith("windows"):
            return PureWindowsPath
        return PurePosixPath

    def _is_platform_state_name(self, name: str) -> bool:
        if self.path_type is PureWindowsPath:
            return name.casefold() == ".blade"
        return name == ".blade"

    def resolve(self, raw_path: str) -> tuple[str, str]:
        path_type = self.path_type
        root = path_type(self.root)
        requested = path_type(raw_path.strip() or ".")
        if ".." in requested.parts:
            raise HTTPException(403, "Access denied")
        if requested.parts and self._is_platform_state_name(requested.parts[0]):
            raise HTTPException(403, "Access denied")
        candidate = requested if requested.is_absolute() else root / requested
        try:
            relative = candidate.relative_to(root)
        except ValueError as exc:
            raise HTTPException(403, "Access denied") from exc
        if relative.parts and self._is_platform_state_name(relative.parts[0]):
            raise HTTPException(403, "Access denied")
        return str(candidate), candidate.name

    def display(self, native_path: str) -> str:
        path_type = self.path_type
        root = path_type(self.root)
        candidate = path_type(native_path)
        try:
            relative = candidate.relative_to(root)
        except ValueError as exc:
            raise HTTPException(403, "Access denied") from exc
        return "." if not relative.parts else relative.as_posix()

    async def request(
        self,
        method: str,
        params: dict[str, Any],
        *,
        timeout: float = 120,
    ) -> Any:
        return await daemon_request(
            self.runtime,
            method,
            {**params, "root": self.root},
            timeout=timeout,
        )

    async def read(self, raw_path: str) -> tuple[str, bytes]:
        path, name = self.resolve(raw_path)
        content = await read_daemon_file(
            self.runtime,
            root=self.root,
            path=path,
        )
        return name, content

    async def write(self, raw_path: str, content: bytes) -> str:
        path, _name = self.resolve(raw_path)
        await self.request(
            "write_file",
            {
                "path": path,
                "content_base64": base64.b64encode(content).decode("ascii"),
            },
        )
        return path

    async def info(self, raw_path: str) -> dict[str, Any]:
        path, _name = self.resolve(raw_path)
        result = await self.request("path_info", {"path": path})
        return result if isinstance(result, dict) else {}


def daemon_session_files(
    session_id: str,
    user_id: str,
) -> DaemonSessionFiles | None:
    binding = get_session_runtime_index().get(session_id)
    if (
        binding is None
        or not is_daemon_backed(binding.runtime_type)
        or not binding.daemon_id
    ):
        return None
    engine = get_engine()
    session = _get_readable_session(engine, session_id, user_id)
    root = engine.session_manager.workspace_display_path(session_id).strip()
    if not root:
        raise HTTPException(500, "daemon 会话缺少工作目录")
    # The authenticated user may be a shared-session viewer. Runtime ownership
    # still belongs to the session owner and was already authorized above.
    runtime = _daemon_runtime(session.user_id, binding.daemon_id)
    return DaemonSessionFiles(runtime=runtime, root=root)

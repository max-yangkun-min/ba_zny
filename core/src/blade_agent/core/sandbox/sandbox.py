"""Sandbox wrapper that adds shared behavior on top of providers."""

from __future__ import annotations

import asyncio
import hashlib
import os
import re
from collections.abc import AsyncIterator
from pathlib import Path
from typing import TYPE_CHECKING, Any, Mapping

from .protocol import (
    DepsInstallProvider,
    EditResult,
    ExecuteResult,
    GrepMatch,
    InteractiveProvider,
    LsEntry,
    ReadResult,
    SandboxExecChunk,
    SandboxProvider,
    StreamingProvider,
    WriteResult,
)

if TYPE_CHECKING:
    from ..events import EventHandler
    from .protocol import InteractiveSession


def _checksum(content: str) -> str:
    return hashlib.md5(content.encode("utf-8")).hexdigest()


class Sandbox:
    """沙盒包装层。包装 SandboxProvider，添加共享逻辑。

    内部使用此类，不要直接使用 SandboxProvider。
    """

    def __init__(
        self,
        provider: SandboxProvider,
        *,
        default_timeout: float = 120.0,
        event_handler: EventHandler | None = None,
        session_id: str = "",
        max_output_bytes: int = 100 * 1024,
    ) -> None:
        self._provider = provider
        self._default_timeout = default_timeout
        self._event_handler = event_handler
        self._session_id = session_id
        self._max_output_bytes = max_output_bytes

    @property
    def id(self) -> str:
        return self._provider.id

    @property
    def root(self) -> Path:
        return self._provider.root

    @property
    def provider(self) -> SandboxProvider:
        return self._provider

    def set_event_handler(self, handler: EventHandler | None) -> None:
        self._event_handler = handler
        if hasattr(self._provider, "event_handler"):
            setattr(self._provider, "event_handler", handler)

    def resolve_path(self, path: str) -> Path:
        """将用户输入路径解析为 host 侧绝对路径，带越界校验。"""
        raw = Path(os.path.normpath(path))
        if not raw.is_absolute():
            resolved = (self.root / raw).resolve(strict=False)
            resolved.relative_to(self.root)
            return resolved

        resolved = raw.resolve(strict=False)
        try:
            resolved.relative_to(self.root)
            return resolved
        except ValueError:
            pass

        if resolved.exists():
            resolved.relative_to(self.root)
            return resolved

        anchor = Path(raw.anchor)
        relative = raw.relative_to(anchor) if raw.anchor else raw
        rebound = (self.root / relative).resolve(strict=False)
        rebound.relative_to(self.root)
        return rebound

    def normalize_path(self, path: str) -> str:
        """将用户输入路径规范化为沙盒内相对路径，给 provider 使用。"""
        resolved = self.resolve_path(path)
        relative = resolved.relative_to(self.root)
        return "." if not relative.parts else str(relative)

    # ------------------------------------------------------------------
    # Capability 判断
    # ------------------------------------------------------------------

    def supports_streaming(self) -> bool:
        """Provider 是否支持流式命令输出。"""
        return isinstance(self._provider, StreamingProvider)

    def supports_interactive(self) -> bool:
        """Provider 是否支持交互式 CLI 会话。"""
        return isinstance(self._provider, InteractiveProvider)

    def supports_deps_install(self) -> bool:
        """Provider 是否支持容器内依赖安装。"""
        return isinstance(self._provider, DepsInstallProvider)

    @property
    def container_session_dir(self) -> str:
        """返回容器内 session 工作目录路径，供 skill runner 注入使用。

        Docker provider 挂载点是 /workspace，本地直接用 host 路径。
        """
        container_dir = getattr(self._provider, "CONTAINER_SESSION_DIR", None)
        if container_dir is not None:
            return str(container_dir)
        return str(self.root)

    # ------------------------------------------------------------------
    # 生命周期
    # ------------------------------------------------------------------

    async def start(self) -> None:
        await self._provider.start()

    async def stop(self) -> None:
        await self._provider.stop()

    # ------------------------------------------------------------------
    # 命令执行
    # ------------------------------------------------------------------

    async def execute(
        self,
        command: str,
        *,
        timeout: float | None = None,
        cwd: str | None = None,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
        event_metadata: Mapping[str, Any] | None = None,
    ) -> ExecuteResult:
        """执行命令。

        当 provider 支持流式输出且提供了 event_metadata 时，消费 execute_stream
        并 emit sandbox:exec:delta 事件（带 loop_name/tool_call_id 路由键）。
        否则直接走 execute_command。
        """
        effective_timeout = timeout if timeout is not None else self._default_timeout
        effective_cwd = self.normalize_path(cwd) if cwd else "."

        if not self.supports_streaming() or not self._event_handler or not event_metadata:
            return await self._provider.execute_command(
                command,
                cwd=effective_cwd,
                timeout=effective_timeout,
                env=env,
                sandbox_type=sandbox_type,
            )

        # 流式路径：直接消费 execute_stream，emit delta 并合并结果
        from ..events import emit

        provider = self._provider
        assert isinstance(provider, StreamingProvider)

        return await self._consume_stream_with_delta(
            provider,
            command,
            cwd=effective_cwd,
            timeout=effective_timeout,
            env=env,
            sandbox_type=sandbox_type,
            emit_fn=lambda data, kind: emit(
                self._event_handler,
                "sandbox:exec:delta",
                self._session_id,
                data=data,
                kind=kind,
                **dict(event_metadata),
            ),
        )

    async def _consume_stream_with_delta(
        self,
        provider: StreamingProvider,
        command: str,
        *,
        cwd: str,
        timeout: float,
        env: Mapping[str, str] | None,
        sandbox_type: str,
        emit_fn: Any,
    ) -> ExecuteResult:
        """消费 execute_stream，emit delta 事件，合并为 ExecuteResult（含截断）。"""
        parts: list[str] = []
        total_bytes = 0
        truncated = False
        exit_code: int | None = None
        timed_out = False

        async for chunk in provider.execute_stream(
            command, cwd=cwd, timeout=timeout, env=env, sandbox_type=sandbox_type,
        ):
            if chunk.kind in ("stdout", "stderr"):
                # delta 事件始终 emit 完整数据（前端需要实时展示）
                emit_fn(chunk.data, chunk.kind)
                # 结果截断逻辑
                if not truncated:
                    encoded = chunk.data.encode("utf-8", errors="replace")
                    remaining = self._max_output_bytes - total_bytes
                    if len(encoded) > remaining:
                        data = encoded[:remaining].decode("utf-8", errors="replace")
                        truncated = True
                    else:
                        data = chunk.data
                    total_bytes += len(encoded)
                    parts.append(data)
            elif chunk.kind == "end":
                exit_code = chunk.exit_code
                timed_out = chunk.timed_out

        output = "".join(parts)
        if truncated:
            output += "\n... (truncated)"
        if timed_out and exit_code is None:
            exit_code = -1

        return ExecuteResult(
            output=output,
            exit_code=exit_code,
            truncated=truncated,
            timed_out=timed_out,
        )

    async def read(
        self,
        path: str,
        *,
        offset: int = 0,
        limit: int | None = None,
    ) -> ReadResult:
        norm = self.normalize_path(path)
        content = await self._provider.read_file(norm)
        lines = content.splitlines(keepends=True)
        start = max(offset, 0)
        end = len(lines) if limit is None else start + max(limit, 0)
        paged = "".join(lines[start:end])
        return ReadResult(content=paged, checksum=_checksum(content), total_lines=len(lines))

    async def write(self, path: str, content: str) -> WriteResult:
        norm = self.normalize_path(path)
        await self._provider.write_file(norm, content)
        resolved = self.resolve_path(path)
        return WriteResult(chars_written=len(content), path=str(resolved))

    async def edit(self, path: str, old_string: str, new_string: str) -> EditResult:
        norm = self.normalize_path(path)
        current = await self._provider.read_file(norm)
        normalized = current.replace("\r\n", "\n")
        old_norm = old_string.replace("\r\n", "\n")
        new_norm = new_string.replace("\r\n", "\n")
        if normalized.count(old_norm) == 0:
            raise ValueError("old_string must appear at least once, found 0")
        updated = normalized.replace(old_norm, new_norm, 1)
        await self._provider.write_file(norm, updated)
        return EditResult(path=str(self.resolve_path(path)))

    async def ls(self, path: str = ".") -> list[LsEntry]:
        norm = self.normalize_path(path)
        return await self._provider.list_directory(norm)

    def _is_binary_file(self, resolved: Path) -> bool:
        try:
            with resolved.open("rb") as file:
                return b"\x00" in file.read(8192)
        except OSError:
            return True

    def _display_path(self, path: Path) -> str:
        try:
            return str(path.relative_to(self.root))
        except ValueError:
            return str(path)

    async def grep(
        self,
        pattern: str,
        path: str = ".",
        *,
        fixed_string: bool = True,
    ) -> list[GrepMatch]:
        resolved = self.resolve_path(path)

        def _grep() -> list[GrepMatch]:
            matcher = None if fixed_string else re.compile(pattern)
            matches: list[GrepMatch] = []

            if resolved.is_file():
                files = [resolved]
            elif resolved.is_dir():
                files = sorted(
                    (candidate for candidate in resolved.rglob("*") if candidate.is_file()),
                    key=lambda candidate: self._display_path(candidate),
                )
            else:
                raise FileNotFoundError(resolved)

            for file_path in files:
                if self._is_binary_file(file_path):
                    continue
                try:
                    with file_path.open(
                        "r",
                        encoding="utf-8",
                        errors="replace",
                        newline=None,
                    ) as file:
                        for index, line in enumerate(file, start=1):
                            text = line.rstrip("\r\n")
                            found = (
                                pattern in text
                                if fixed_string
                                else bool(matcher.search(text)) if matcher is not None else False
                            )
                            if found:
                                matches.append(
                                    GrepMatch(
                                        path=self._display_path(file_path),
                                        line_number=index,
                                        line=text,
                                    )
                                )
                except (OSError, UnicodeError):
                    continue

            return matches

        return await asyncio.to_thread(_grep)

    async def glob(self, pattern: str, path: str = ".") -> list[str]:
        resolved = self.resolve_path(path)

        def _glob() -> list[str]:
            if not resolved.exists():
                raise FileNotFoundError(resolved)
            return sorted(self._display_path(match) for match in resolved.glob(pattern))

        return await asyncio.to_thread(_glob)

    # ------------------------------------------------------------------
    # Capability 委托方法
    # ------------------------------------------------------------------

    async def execute_stream(
        self,
        command: str,
        *,
        cwd: str | None = None,
        timeout: float | None = None,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> AsyncIterator[SandboxExecChunk]:
        """流式执行命令。不支持时 fallback 到 execute() 包装为单 chunk。"""
        effective_timeout = timeout if timeout is not None else self._default_timeout
        effective_cwd = self.normalize_path(cwd) if cwd else "."
        if isinstance(self._provider, StreamingProvider):
            async for chunk in self._provider.execute_stream(
                command,
                cwd=effective_cwd,
                timeout=effective_timeout,
                env=env,
                sandbox_type=sandbox_type,
            ):
                yield chunk
        else:
            result = await self.execute(
                command, cwd=cwd, timeout=timeout, env=env, sandbox_type=sandbox_type,
            )
            yield SandboxExecChunk(kind="stdout", data=result.output)
            yield SandboxExecChunk(
                kind="end",
                exit_code=result.exit_code,
                timed_out=result.timed_out,
            )

    async def exec_interactive(
        self,
        command: str,
        *,
        cwd: str | None = None,
        timeout: float = 300,
    ) -> InteractiveSession:
        """交互式执行。不支持时抛出 NotImplementedError。"""
        if not isinstance(self._provider, InteractiveProvider):
            raise NotImplementedError("Provider does not support interactive execution")
        effective_cwd = self.normalize_path(cwd) if cwd else None
        return await self._provider.exec_interactive(command, cwd=effective_cwd, timeout=timeout)

    async def install_requirements(
        self,
        *,
        cache_key: str,
        sandbox_type: str = "default",
        requirements_path: str | None = None,
        pyproject_path: str | None = None,
        inline_packages: list[str] | None = None,
    ) -> None:
        """依赖安装。不支持时抛出 NotImplementedError。"""
        if not isinstance(self._provider, DepsInstallProvider):
            raise NotImplementedError("Provider does not support dependency installation")
        await self._provider.install_requirements(
            cache_key=cache_key,
            sandbox_type=sandbox_type,
            requirements_path=requirements_path,
            pyproject_path=pyproject_path,
            inline_packages=inline_packages,
        )

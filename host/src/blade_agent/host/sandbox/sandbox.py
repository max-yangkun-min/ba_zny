"""Sandbox wrapper that adds shared behavior on top of providers."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import posixpath
import re
import shlex
import shutil
from collections.abc import AsyncIterator
from pathlib import Path, PurePosixPath
from typing import TYPE_CHECKING, Any, Mapping

from blade_agent.core.protocols.execution import (
    EditResult,
    ExecuteResult,
    GrepMatch,
    LsEntry,
    ReadResult,
    WriteResult,
)

from blade_agent.host.paths import to_display_cwd

from ..container_paths import CONTAINER_AGENT_HOME
from ._shell_output_text import decode_shell_output
from .protocol import (
    BackgroundProvider,
    DepsInstallProvider,
    SandboxExecChunk,
    SandboxProvider,
    StreamingProvider,
)

if TYPE_CHECKING:
    from blade_agent.core.events import EventHandler


def local_workspace_files(root: Path, paths: list[str]) -> set[str]:
    root = root.resolve()
    files = set()
    for path in paths:
        try:
            resolved = (root / path).resolve(strict=True)
            if resolved.is_relative_to(root) and resolved.is_file():
                files.add(path)
        except (OSError, RuntimeError, ValueError):
            continue
    return files


def _checksum(content: str) -> str:
    return hashlib.md5(content.encode("utf-8")).hexdigest()


def _is_under(path: PurePosixPath, root: PurePosixPath) -> bool:
    return path == root or root in path.parents


def _normalize_container_path(
    path: str,
    *,
    container_workspace: str,
    workspace_root: Path | None = None,
    user_home_root: Path | None = None,
) -> str:
    raw_text = (path or ".").strip() or "."
    if workspace_root is not None:
        host_candidate = Path(raw_text)
        if host_candidate.is_absolute():
            workspace_resolved = Path(os.path.realpath(workspace_root))
            resolved_host = Path(os.path.realpath(host_candidate))
            try:
                rel = resolved_host.relative_to(workspace_resolved)
            except ValueError:
                root_host = Path(
                    os.path.realpath(
                        user_home_root
                        if user_home_root is not None
                        else workspace_resolved / ".root"
                    )
                )
                try:
                    home_rel = resolved_host.relative_to(root_host)
                except ValueError:
                    pass
                else:
                    return (
                        PurePosixPath(CONTAINER_AGENT_HOME) / PurePosixPath(*home_rel.parts)
                    ).as_posix()
            else:
                return (
                    PurePosixPath(container_workspace) / PurePosixPath(*rel.parts)
                ).as_posix()

    raw = PurePosixPath(raw_text)
    if raw.is_absolute():
        normalized = PurePosixPath(posixpath.normpath(raw.as_posix()))
    else:
        normalized = PurePosixPath(container_workspace) / raw
        normalized = PurePosixPath(posixpath.normpath(normalized.as_posix()))

    return normalized.as_posix()


def _build_grep_command(pattern: str, path: str, *, fixed_string: bool) -> str:
    import shlex

    pattern_arg = shlex.quote(pattern)
    path_arg = shlex.quote(path)
    rg_mode = "-F" if fixed_string else ""
    grep_mode = "-F" if fixed_string else "-E"
    return (
        "if command -v rg >/dev/null 2>&1; then "
        f"rg --with-filename --line-number --no-heading --color never --no-ignore --glob '!.*' {rg_mode} -e {pattern_arg} -- {path_arg}; "
        "status=$?; [ \"$status\" -eq 1 ] && exit 0; exit \"$status\"; "
        "else "
        f"grep -RHIn {grep_mode} --exclude-dir='.*' -- {pattern_arg} {path_arg}; "
        "status=$?; [ \"$status\" -eq 1 ] && exit 0; exit \"$status\"; "
        "fi"
    )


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

    def _host_home_root(self) -> Path:
        user_home = getattr(self._provider, "_user_home_host_path", None)
        if isinstance(user_home, Path):
            return user_home.resolve()
        return self.root / ".root"

    def resolve_path(self, path: str) -> Path:
        """将用户输入路径规范化，并在已挂载路径可映射时返回 host 路径。"""
        container_workspace = (
            self.container_session_dir if self._uses_container_paths() else to_display_cwd(self.root)
        )
        if self._uses_container_paths() or str(path).startswith("/root"):
            container_path = PurePosixPath(self.normalize_path(path))
            if _is_under(container_path, PurePosixPath(container_workspace)):
                rel = container_path.relative_to(PurePosixPath(container_workspace))
                return self.root / Path(*rel.parts)
            if _is_under(container_path, PurePosixPath(CONTAINER_AGENT_HOME)):
                rel = container_path.relative_to(PurePosixPath(CONTAINER_AGENT_HOME))
                return self._host_home_root() / Path(*rel.parts)
            return Path(container_path.as_posix())
        root = Path(os.path.realpath(self.root))
        raw = Path(os.path.normpath(path))
        if not raw.is_absolute():
            return Path(os.path.realpath(root / raw))

        return Path(os.path.realpath(raw))

    def normalize_path(self, path: str) -> str:
        """将用户输入路径规范化为沙盒内相对路径，给 provider 使用。"""
        if getattr(self._provider, "passthrough_paths", False):
            return path
        if self._uses_container_paths() or str(path).startswith("/root"):
            return _normalize_container_path(
                path,
                container_workspace=(
                    self.container_session_dir
                    if self._uses_container_paths()
                    else to_display_cwd(self.root)
                ),
                workspace_root=self.root,
                user_home_root=self._host_home_root(),
            )
        resolved = self.resolve_path(path)
        try:
            relative = resolved.relative_to(self.root)
        except ValueError:
            return str(resolved)
        return "." if not relative.parts else str(relative)

    def _provider_path(self, path: str) -> str:
        if getattr(self._provider, "passthrough_paths", False):
            return path
        if self._uses_container_paths():
            return self.normalize_path(path)
        resolved = self.resolve_path(path)
        try:
            relative = resolved.relative_to(self.root)
        except ValueError:
            return str(resolved)
        return "." if not relative.parts else str(relative)

    def _provider_read_path(self, path: str) -> str:
        """Resolve reads while allowing absolute paths outside sandbox roots."""
        try:
            return self._provider_path(path)
        except ValueError:
            raw = PurePosixPath(str(path))
            if not raw.is_absolute():
                raise
            return PurePosixPath(posixpath.normpath(raw.as_posix())).as_posix()

    def _mutation_result_path(self, path: str, provider_path: str) -> tuple[str, bool]:
        """Return the mutation path plus whether host post-processing may use it."""
        if getattr(self._provider, "remote_filesystem", False):
            return provider_path, False
        if getattr(self._provider, "passthrough_paths", False):
            return provider_path, False
        if not self._uses_container_paths():
            return str(self.resolve_path(path)), True

        runtime_path = PurePosixPath(provider_path)
        mapped_roots = (
            PurePosixPath(self.container_session_dir),
            PurePosixPath(CONTAINER_AGENT_HOME),
        )
        if any(_is_under(runtime_path, root) for root in mapped_roots):
            host_path = self.resolve_path(path)
            resolved_host_path = Path(os.path.realpath(host_path))
            host_roots = (
                Path(os.path.realpath(self.root)),
                Path(os.path.realpath(self._host_home_root())),
            )
            if any(
                resolved_host_path == root or root in resolved_host_path.parents
                for root in host_roots
            ):
                return str(host_path), True
        return provider_path, False

    def _ensure_host_path_confined(self, path: str, root: str) -> None:
        host_path = Path(os.path.realpath(self.resolve_path(path)))
        host_root = Path(os.path.realpath(self.resolve_path(root)))
        try:
            host_path.relative_to(host_root)
        except ValueError as exc:
            raise ValueError(f"path '{path}' must stay within {root}") from exc

    def _uses_container_paths(self) -> bool:
        container_dir = getattr(self._provider, "CONTAINER_SESSION_DIR", None)
        if not isinstance(container_dir, str):
            return False
        return bool(container_dir)


    def supports_streaming(self) -> bool:
        """Provider 是否支持流式命令输出。"""
        return isinstance(self._provider, StreamingProvider)

    def supports_deps_install(self) -> bool:
        """Provider 是否支持容器内依赖安装。"""
        return isinstance(self._provider, DepsInstallProvider)

    @property
    def container_session_dir(self) -> str:
        """返回容器内 session 工作目录路径，供 skill runner 注入使用。

        Docker provider 使用容器内 session 工作目录，本地直接用 host 路径。
        """
        container_dir = getattr(self._provider, "CONTAINER_SESSION_DIR", None)
        if container_dir is not None:
            return str(container_dir)
        return str(self.root)


    async def start(self) -> None:
        await self._provider.start()

    async def stop(self) -> None:
        await self._provider.stop()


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
        effective_cwd = self._provider_path(cwd) if cwd else "."

        if not self.supports_streaming() or not self._event_handler or not event_metadata:
            return await self._provider.execute_command(
                command,
                cwd=effective_cwd,
                timeout=effective_timeout,
                env=env,
                sandbox_type=sandbox_type,
            )

        from blade_agent.core.events import emit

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
                emit_fn(chunk.data, chunk.kind)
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
        norm = self._provider_read_path(path)
        content = await self._provider.read_file(norm)
        lines = content.splitlines(keepends=True)
        start = max(offset, 0)
        end = len(lines) if limit is None else start + max(limit, 0)
        paged = "".join(lines[start:end])
        return ReadResult(content=paged, checksum=_checksum(content), total_lines=len(lines))

    async def workspace_files(
        self, *, host_root: Path, runtime_root: str, paths: list[str]
    ) -> set[str]:
        if not getattr(self._provider, "remote_filesystem", False):
            return await asyncio.to_thread(local_workspace_files, host_root, paths)

        # Resolve symlinks and check file type inside BSS. Only return indices,
        # so filenames with shell metacharacters or newlines cannot alter parsing.
        arguments = shlex.join(paths)
        command = (
            'root=$(realpath -e -- . && printf .) || exit 1; root=${root%??}; i=0; '
            f'for path in {arguments}; do '
            'if resolved=$(realpath -e -- "$root/$path" 2>/dev/null && printf .); then '
            'resolved=${resolved%??}; '
            'case "$resolved" in "${root%/}"/*) '
            '[ ! -f "$resolved" ] || printf "%s " "$i";; esac; fi; '
            'i=$((i + 1)); done'
        )
        result = await self._provider.execute_command(
            command, cwd=runtime_root, timeout=10
        )
        if result.exit_code != 0:
            return set()
        indices = set(result.output.split())
        return {path for index, path in enumerate(paths) if str(index) in indices}

    async def read_bytes(self, path: str, *, max_bytes: int | None = None) -> bytes:
        norm = self._provider_read_path(path)
        reader = getattr(self._provider, "read_file_bytes", None)
        if max_bytes is not None:
            if max_bytes <= 0 or not callable(reader):
                raise ValueError("运行环境不支持有界文件读取")
            content = await reader(norm, max_bytes=max_bytes)
            if len(content) > max_bytes:
                raise ValueError("文件超过读取大小上限")
            return content
        if callable(reader):
            return await reader(norm)
        content = await self._provider.read_file(norm)
        return content.encode("utf-8")

    async def write(self, path: str, content: str) -> WriteResult:
        norm = self._provider_path(path)
        await self._provider.write_file(norm, content)
        result_path, host_accessible = self._mutation_result_path(path, norm)
        return WriteResult(
            chars_written=len(content),
            path=result_path,
            host_accessible=host_accessible,
        )

    async def write_confined(
        self,
        path: str,
        content: str,
        *,
        root: str,
    ) -> WriteResult:
        norm = self._provider_path(path)
        provider_root = self._provider_path(root)
        confined_writer = getattr(self._provider, "write_file_confined", None)
        if callable(confined_writer):
            await confined_writer(norm, content, root=provider_root)
        else:
            self._ensure_host_path_confined(path, root)
            await self._provider.write_file(norm, content)
        result_path, host_accessible = self._mutation_result_path(path, norm)
        return WriteResult(
            chars_written=len(content),
            path=result_path,
            host_accessible=host_accessible,
        )

    async def edit(self, path: str, old_string: str, new_string: str) -> EditResult:
        norm = self._provider_path(path)
        current = await self._provider.read_file(norm)
        normalized = current.replace("\r\n", "\n")
        old_norm = old_string.replace("\r\n", "\n")
        new_norm = new_string.replace("\r\n", "\n")
        if normalized.count(old_norm) == 0:
            raise ValueError("old_string must appear at least once, found 0")
        updated = normalized.replace(old_norm, new_norm, 1)
        await self._provider.write_file(norm, updated)
        result_path, host_accessible = self._mutation_result_path(path, norm)
        return EditResult(path=result_path, host_accessible=host_accessible)

    async def ls(self, path: str = ".") -> list[LsEntry]:
        norm = self._provider_path(path)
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

    async def _grep_python(
        self,
        pattern: str,
        *,
        fixed_string: bool = True,
        include_hidden: bool = False,
        resolved: Path,
    ) -> list[GrepMatch]:
        def _grep() -> list[GrepMatch]:
            matcher = None if fixed_string else re.compile(pattern)
            matches: list[GrepMatch] = []

            if resolved.is_file():
                files = [resolved]
            elif resolved.is_dir():
                files: list[Path] = []
                for candidate in resolved.rglob("*"):
                    if candidate.is_file():
                        if not include_hidden:
                            rel = candidate.relative_to(resolved)
                            if any(part.startswith(".") for part in rel.parts):
                                continue
                        files.append(candidate)
                files.sort(key=self._display_path)
            else:
                raise FileNotFoundError(f"搜索路径不存在: {resolved}")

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

    async def _grep_ripgrep(
        self,
        pattern: str,
        resolved: Path,
        *,
        include_hidden: bool = False,
    ) -> list[GrepMatch]:
        cmd = ["rg", "--json", "--fixed-strings", "--no-ignore"]
        if not include_hidden:
            cmd.extend(["--glob", "!.*"])
        else:
            cmd.append("--hidden")
        cmd.extend(["-e", pattern, "--", str(resolved)])

        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, stderr = await proc.communicate()
        if proc.returncode not in (0, 1):
            detail = decode_shell_output(stderr).strip() or f"ripgrep failed: {proc.returncode}"
            raise RuntimeError(detail)

        matches: list[GrepMatch] = []
        for line in decode_shell_output(stdout).splitlines():
            if not line.strip():
                continue
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            if entry.get("type") != "match":
                continue
            data = entry.get("data", {})
            path_obj = data.get("path", {})
            file_path = path_obj.get("text", "")
            try:
                rel_path = str(Path(file_path).relative_to(self.root))
            except ValueError:
                rel_path = file_path

            for submatch_line in data.get("lines", {}).get("text", "").rstrip("\r\n").split("\n"):
                matches.append(
                    GrepMatch(
                        path=rel_path,
                        line_number=data.get("line_number", 0),
                        line=submatch_line.rstrip("\r\n"),
                    )
                )
        return matches

    async def grep(
        self,
        pattern: str,
        path: str = ".",
        *,
        fixed_string: bool = True,
    ) -> list[GrepMatch]:
        if self._uses_container_paths():
            norm = self.normalize_path(path)
            command = _build_grep_command(pattern, norm, fixed_string=fixed_string)
            result = await self._provider.execute_command(
                command,
                cwd=self.container_session_dir,
                timeout=60,
            )
            if result.exit_code not in (0, 1):
                raise RuntimeError(result.output.strip() or f"grep failed: {result.exit_code}")
            matches: list[GrepMatch] = []
            for line in result.output.splitlines():
                if not line:
                    continue
                file_path, sep, rest = line.partition(":")
                if not sep:
                    continue
                line_no_text, sep, text = rest.partition(":")
                if not sep:
                    continue
                try:
                    line_number = int(line_no_text)
                except ValueError:
                    line_number = 0
                matches.append(
                    GrepMatch(
                        path=file_path,
                        line_number=line_number,
                        line=text,
                    )
                )
            return matches

        resolved = self.resolve_path(path)
        if not resolved.exists():
            raise FileNotFoundError(resolved)

        try:
            rel = resolved.relative_to(self.root)
            include_hidden = any(part.startswith(".") for part in rel.parts)
        except ValueError:
            include_hidden = False

        if fixed_string and shutil.which("rg"):
            return await self._grep_ripgrep(pattern, resolved, include_hidden=include_hidden)

        return await self._grep_python(
            pattern,
            fixed_string=fixed_string,
            include_hidden=include_hidden,
            resolved=resolved,
        )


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

    def _normalize_background_cwd(self, cwd: str | None) -> str:
        base = self.container_session_dir
        relative = self._provider_path(cwd) if cwd else "."
        if relative.startswith("/"):
            return relative
        if relative == ".":
            return base
        if base.startswith("/"):
            return str(PurePosixPath(base) / PurePosixPath(relative))
        return str(Path(base) / Path(relative))

    async def start_background(
        self,
        bg_id: str,
        command: str,
        *,
        cwd: str | None = None,
        run_nonce: str,
        description: str = "",
        owner: str | None = None,
        env: Mapping[str, str] | None = None,
        sandbox_type: str = "default",
    ) -> None:
        if not isinstance(self._provider, BackgroundProvider):
            raise NotImplementedError("Provider does not support background execution")
        await self._provider.start_background(
            bg_id,
            command,
            cwd=self._normalize_background_cwd(cwd),
            run_nonce=run_nonce,
            description=description,
            owner=owner,
            env=env,
            sandbox_type=sandbox_type,
        )

    async def probe_background_identities(
        self,
        specs: Mapping[int, str],
        *,
        sandbox_type: str = "default",
    ) -> dict[int, Any]:
        if not isinstance(self._provider, BackgroundProvider):
            raise NotImplementedError("Provider does not support background execution")
        return await self._provider.probe_background_identities(
            specs, sandbox_type=sandbox_type
        )


    def background_host_root(self) -> Path:
        if not isinstance(self._provider, BackgroundProvider):
            raise NotImplementedError("Provider does not support background execution")
        return self._provider.background_host_root()

    async def read_background_log(self, bg_id: str, *, tail: int | None = None) -> str:
        if not isinstance(self._provider, BackgroundProvider):
            raise NotImplementedError("Provider does not support background execution")
        return await self._provider.read_background_log(bg_id, tail=tail)

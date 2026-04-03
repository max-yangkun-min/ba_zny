"""Sandbox wrapper that adds shared behavior on top of providers."""

from __future__ import annotations

import asyncio
import hashlib
import os
import re
from pathlib import Path
from typing import Mapping

from .protocol import (
    EditResult,
    ExecuteResult,
    GrepMatch,
    LsEntry,
    ReadResult,
    SandboxProvider,
    WriteResult,
)


def _checksum(content: str) -> str:
    return hashlib.md5(content.encode("utf-8")).hexdigest()


class Sandbox:
    """沙盒包装层。包装 SandboxProvider，添加共享逻辑。

    内部使用此类，不要直接使用 SandboxProvider。
    """

    def __init__(self, provider: SandboxProvider, *, default_timeout: float = 120.0) -> None:
        self._provider = provider
        self._default_timeout = default_timeout

    @property
    def id(self) -> str:
        return self._provider.id

    @property
    def root(self) -> Path:
        return self._provider.root

    @property
    def provider(self) -> SandboxProvider:
        return self._provider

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
    ) -> ExecuteResult:
        effective_timeout = timeout if timeout is not None else self._default_timeout
        effective_cwd = self.normalize_path(cwd) if cwd else "."
        return await self._provider.execute_command(
            command,
            cwd=effective_cwd,
            timeout=effective_timeout,
            env=env,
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

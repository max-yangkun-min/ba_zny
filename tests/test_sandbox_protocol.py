"""Tests for sandbox protocol definitions."""

from __future__ import annotations

from pathlib import Path
from typing import cast

from blade_agent.core.sandbox import LocalSandboxProvider
from blade_agent.core.sandbox.protocol import (
    EditResult,
    ExecuteResult,
    GrepMatch,
    LsEntry,
    ReadResult,
    SandboxProvider,
    SandboxProviderFactory,
    WriteResult,
)


def test_local_sandbox_provider_satisfies_runtime_checkable_protocol(tmp_path: Path):
    provider = LocalSandboxProvider(tmp_path)
    assert isinstance(provider, SandboxProvider)


def test_class_missing_protocol_method_fails_runtime_checkable():
    class MissingStop:
        @property
        def id(self) -> str:
            return "missing-stop"

        @property
        def root(self) -> Path:
            return Path(".")

        async def execute_command(self, command: str, **kwargs) -> ExecuteResult:
            return ExecuteResult(output=command)

        async def read_file(self, path: str) -> str:
            return path

        async def write_file(self, path: str, content: str) -> None:
            return None

        async def list_directory(self, path: str = ".") -> list[LsEntry]:
            return [LsEntry(name=path, is_dir=True, size=0)]

        async def start(self) -> None:
            return None

    assert not isinstance(MissingStop(), SandboxProvider)


def test_result_dataclasses_construct_and_expose_fields():
    execute = ExecuteResult(output="hello", exit_code=0, truncated=True, timed_out=False)
    read = ReadResult(content="a\nb\n", checksum="abc123", total_lines=2)
    write = WriteResult(chars_written=5, path="/tmp/file.txt")
    edit = EditResult(path="/tmp/file.txt")
    ls_entry = LsEntry(name="folder", is_dir=True, size=0)
    grep = GrepMatch(path="src/main.py", line_number=9, line="print('x')")

    assert execute.output == "hello"
    assert execute.exit_code == 0
    assert execute.truncated is True
    assert execute.timed_out is False
    assert read.content == "a\nb\n"
    assert read.checksum == "abc123"
    assert read.total_lines == 2
    assert write.chars_written == 5
    assert write.path == "/tmp/file.txt"
    assert edit.path == "/tmp/file.txt"
    assert ls_entry.name == "folder"
    assert ls_entry.is_dir is True
    assert ls_entry.size == 0
    assert grep.path == "src/main.py"
    assert grep.line_number == 9
    assert grep.line == "print('x')"


def test_sandbox_provider_factory_type_compatibility(tmp_path: Path):
    def factory(root: Path) -> SandboxProvider:
        return LocalSandboxProvider(root)

    typed_factory = cast(SandboxProviderFactory, factory)
    provider = typed_factory(tmp_path / "session")

    assert isinstance(provider, SandboxProvider)
    assert provider.root == (tmp_path / "session").resolve()

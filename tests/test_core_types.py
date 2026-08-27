from __future__ import annotations

import json
from dataclasses import asdict
from pathlib import Path

import pytest

from blade_agent.core.protocols.execution import (
    CommandRunner,
    EditResult,
    ExecChunk,
    ExecuteResult,
    FileSystem,
    GrepMatch,
    LsEntry,
    ReadResult,
    SkillRunner,
    WriteResult,
)
from blade_agent.core.protocols.history import CheckpointGranularity, HistoryStore
from blade_agent.core.protocols.llm import LLMClient
from blade_agent.core.protocols.tracing import TracingProvider
from blade_agent.core.protocols.tool_host import (
    ApprovalDecision,
    ApprovalResult,
    ToolApproval,
    ToolProvider,
)
from blade_agent.core.runtime.types import (
    AgentLoopResult,
    BUILTIN_PROVIDERS,
    LLMRequestConfig,
    ToolCallContext,
    ToolResult,
    ToolSpec,
)


class _FakeCommandRunner:
    async def run_command(self, command: str, **_: object) -> ExecuteResult:
        return ExecuteResult(output=command, exit_code=0)

    async def _stream(self):
        yield ExecChunk(kind="stdout", data="chunk")

    def run_command_stream(self, command: str, **_: object):
        return self._stream()

    async def run_background(self, command: str, **_: object) -> str:
        return f"bg:{command}"

    async def get_background_status(self, task_id: str) -> dict[str, object] | None:
        return {"task_id": task_id}

    async def stop_background(self, task_id: str) -> str:
        return task_id

    @property
    def workspace_root(self) -> Path:
        return Path("/tmp")


class _FakeFileSystem:
    async def read_file(self, path: str, **_: object) -> ReadResult:
        return ReadResult(content=path, checksum="abc", total_lines=1)

    async def write_file(self, path: str, content: str) -> WriteResult:
        return WriteResult(chars_written=len(content), path=path)

    async def write_file_confined(
        self,
        path: str,
        content: str,
        *,
        root: str,
    ) -> WriteResult:
        del root
        return await self.write_file(path, content)

    async def edit_file(self, path: str, old: str, new: str) -> EditResult:
        return EditResult(path=path)

    async def list_directory(self, path: str = ".") -> list[LsEntry]:
        return [LsEntry(name=path, is_dir=True, size=0)]

    async def grep(self, pattern: str, **_: object) -> list[GrepMatch]:
        return [GrepMatch(path="a.txt", line_number=1, line=pattern)]


class _FakeSkillRunner:
    async def run_skill_tool(
        self,
        skill_dir: Path,
        tool_name: str,
        arguments: dict[str, object],
        *,
        injections: dict[str, object] | None = None,
        env: dict | None = None,
    ) -> ToolResult:
        return ToolResult(output=f"{skill_dir}:{tool_name}:{arguments}:{injections}")


class _FakeToolProvider:
    @property
    def name(self) -> str:
        return "fake"

    def list_tools(self, *, include_providers=None) -> list[ToolSpec]:
        return [
            ToolSpec(
                name="fake:tool",
                display_name="假工具",
                description="desc",
                parameters={"type": "object"},
            )
        ]

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, object],
        *,
        context: ToolCallContext,
    ) -> ToolResult:
        return ToolResult(output=f"{tool_name}:{arguments}:{context.session_id}")


class _FakeToolApproval:
    async def check(
        self,
        tool_name: str,
        arguments: dict[str, object],
        context: ToolCallContext,
    ) -> ApprovalResult:
        return ApprovalResult(decision=ApprovalDecision.APPROVE)


class _FakeHistoryStore:
    def append(
        self,
        entry: dict[str, object],
        *,
        branch_tip: str | None = None,
    ) -> str:
        del branch_tip
        return str(entry.get("id", "1"))

    def entries(self, *, branch_tip: str | None = None) -> list[dict[str, object]]:
        return [{"id": branch_tip or "root"}]

    def list_checkpoints(
        self,
        *,
        granularity: CheckpointGranularity = CheckpointGranularity.USER_MESSAGE,
        branch_tip: str | None = None,
    ) -> list[dict[str, object]]:
        return [{"granularity": granularity.value, "branch_tip": branch_tip}]

    def checkout(self, checkpoint_id: str, position: str) -> dict[str, object]:
        return {"checkpoint_id": checkpoint_id, "position": position}

    def get_pending_tool_calls(
        self,
        *,
        branch_tip: str | None = None,
    ) -> list[tuple[str, dict[str, object]]]:
        return [("tool-1", {"branch_tip": branch_tip})]

    def mark_deprecated(self, entry_ids, reason: str) -> None:
        del entry_ids, reason

    def deprecated_ids(self, *, branch_tip: str | None = None) -> frozenset[str]:
        del branch_tip
        return frozenset()

    @property
    def branches(self) -> list[str]:
        return ["root"]

    @property
    def active_branch(self) -> str | None:
        return "root"


class _FakeLLMClient:
    async def complete(self, messages, **kwargs):
        return {"role": "assistant", "content": messages[-1]["content"]}

    def prepare_history(self, messages, *, config=None):
        return list(messages)

    @property
    def default_model(self) -> str:
        return "fake-model"


class _FakeTracingProvider:
    def on_chat_start(self, **_: object) -> None:
        return None

    def on_chat_end(self, **_: object) -> None:
        return None

    def on_llm_request(self, **_: object) -> None:
        return None

    def on_llm_response(self, **_: object) -> None:
        return None

    def on_llm_error(self, **_: object) -> None:
        return None

    def on_tool_start(self, **_: object) -> None:
        return None

    def on_tool_end(self, **_: object) -> None:
        return None

    def get_extra_headers(self, **_: object) -> dict[str, str]:
        return {}

    def flush(self) -> None:
        return None


def test_core_protocols_are_runtime_checkable() -> None:
    assert isinstance(_FakeCommandRunner(), CommandRunner)
    assert isinstance(_FakeFileSystem(), FileSystem)
    assert isinstance(_FakeSkillRunner(), SkillRunner)
    assert isinstance(_FakeToolProvider(), ToolProvider)
    assert isinstance(_FakeToolApproval(), ToolApproval)
    assert isinstance(_FakeHistoryStore(), HistoryStore)
    assert isinstance(_FakeLLMClient(), LLMClient)
    assert isinstance(_FakeTracingProvider(), TracingProvider)


def test_core_types_support_round_trip_serialization() -> None:
    spec = ToolSpec(
        name="mcp:github:get_issues",
        display_name="获取 Issues",
        description="desc",
        parameters={"type": "object", "properties": {"repo": {"type": "string"}}},
    )
    config = LLMRequestConfig(
        model="gpt-test",
        enable_thinking=True,
        extra_headers={"x-test": "1"},
    )
    execute_result = ExecuteResult(output="ok", exit_code=0, truncated=True)
    loop_result = AgentLoopResult(
        output="done",
        turns_used=2,
        pause_tool={"name": "AskUserQuestion"},
        finish_reason="paused",
    )

    spec_round_trip = ToolSpec(**json.loads(json.dumps(asdict(spec), ensure_ascii=False)))
    config_round_trip = LLMRequestConfig(
        **json.loads(json.dumps(asdict(config), ensure_ascii=False))
    )
    execute_round_trip = ExecuteResult(
        **json.loads(json.dumps(asdict(execute_result), ensure_ascii=False))
    )
    loop_round_trip = AgentLoopResult(
        **json.loads(json.dumps(asdict(loop_result), ensure_ascii=False))
    )

    assert spec_round_trip == spec
    assert config_round_trip == config
    assert execute_round_trip == execute_result
    assert loop_round_trip == loop_result


def test_tool_spec_namespaces_and_builtin_providers() -> None:
    assert BUILTIN_PROVIDERS == frozenset({
        "bash",
        "file_ops",
        "skill",
        "builtin",
        "fork",
        "search",
        "webfetch",
        "knowledge",
        "workspace",
    })
    assert "mcp" not in BUILTIN_PROVIDERS
    assert ToolSpec(
        name="Bash",
        display_name="执行命令",
        description="desc",
        parameters={"type": "object"},
    ).name == "Bash"
    assert ToolSpec(
        name="mcp:github:get_issues",
        display_name="获取 Issues",
        description="desc",
        parameters={"type": "object"},
    ).name.startswith("mcp:")
    with pytest.raises(AttributeError):
        BUILTIN_PROVIDERS.add("extra")  # type: ignore[attr-defined]


def test_llm_request_config_with_extra_headers_returns_replaced_copy() -> None:
    config = LLMRequestConfig(
        model="gpt-test",
        enable_thinking=True,
        extra_headers={"X-Base": "1"},
    )

    updated = config.with_extra_headers({"X-Trace": "1"})

    assert updated == LLMRequestConfig(
        model="gpt-test",
        enable_thinking=True,
        extra_headers={"X-Trace": "1"},
    )
    assert config.extra_headers == {"X-Base": "1"}

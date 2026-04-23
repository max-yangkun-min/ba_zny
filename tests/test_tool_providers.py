from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.events import Event
from blade_agent.core.protocols.execution import (
    EditResult,
    ExecuteResult,
    GrepMatch,
    LsEntry,
    ReadResult,
    WriteResult,
)
from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec
from blade_agent.host.sessions import SessionManager
from blade_agent.host.skills import SkillRegistry
from blade_agent.host.tool_host import (
    BashToolProvider,
    BuiltinToolProvider,
    FileToolProvider,
    ForkRequest,
    ForkToolProvider,
    SkillToolProvider,
    ToolRegistry,
)


class FakeCommandRunner:
    def __init__(self) -> None:
        self.run_calls: list[tuple[str, str, float, dict[str, str] | None]] = []
        self.bg_calls: list[tuple[str, str, str | None, str]] = []

    async def run_command(
        self,
        command: str,
        *,
        cwd: str = ".",
        timeout: float = 120,
        env: dict[str, str] | None = None,
    ) -> ExecuteResult:
        self.run_calls.append((command, cwd, timeout, env))
        return ExecuteResult(output="hello", exit_code=0)

    def run_command_stream(self, *args: Any, **kwargs: Any):  # pragma: no cover
        raise NotImplementedError

    async def run_background(
        self,
        command: str,
        *,
        cwd: str = ".",
        task_id: str | None = None,
        description: str = "",
        on_complete=None,
    ) -> str:
        self.bg_calls.append((command, cwd, task_id, description))
        if on_complete is not None:
            asyncio.get_running_loop().call_soon(
                on_complete,
                {
                    "id": task_id or "bg-1",
                    "task_id": task_id or "bg-1",
                    "command": command,
                    "description": description,
                    "status": "done",
                    "exit_code": 0,
                    "elapsed_seconds": 0.1,
                    "output_preview": ["done"],
                },
            )
        return task_id or "bg-1"

    async def get_background_status(self, task_id: str) -> dict[str, Any] | None:  # pragma: no cover
        return None

    async def stop_background(self, task_id: str) -> str:  # pragma: no cover
        return task_id

    @property
    def workspace_root(self) -> Path:
        return Path.cwd()


class FakeFileSystem:
    def __init__(self) -> None:
        self.read_calls: list[tuple[str, int, int | None]] = []
        self.write_calls: list[tuple[str, str]] = []
        self.edit_calls: list[tuple[str, str, str]] = []
        self.list_calls: list[str] = []
        self.grep_calls: list[tuple[str, str, str | None]] = []
        self._edited = False
        self._reads = {
            "notes.txt": ReadResult("alpha\nbeta\n", "sum-1", 2),
            "edited.txt": ReadResult("one\ntwo\n", "sum-2", 2),
        }

    async def read_file(
        self,
        path: str,
        *,
        offset: int = 0,
        limit: int | None = None,
    ) -> ReadResult:
        self.read_calls.append((path, offset, limit))
        name = Path(path).name
        if name == "edited.txt" and self._edited:
            return ReadResult("one\nthree\n", "sum-3", 2)
        return self._reads[name]

    async def write_file(self, path: str, content: str) -> WriteResult:
        self.write_calls.append((path, content))
        return WriteResult(chars_written=len(content), path=f"/tmp/{Path(path).name}")

    async def edit_file(self, path: str, old: str, new: str) -> EditResult:
        self.edit_calls.append((path, old, new))
        self._edited = True
        return EditResult(path=f"/tmp/{Path(path).name}")

    async def list_directory(self, path: str = ".") -> list[LsEntry]:
        self.list_calls.append(path)
        return [LsEntry(name="src", is_dir=True, size=0), LsEntry(name="app.py", is_dir=False, size=12)]

    async def grep(
        self,
        pattern: str,
        *,
        path: str = ".",
        include: str | None = None,
    ) -> list[GrepMatch]:
        self.grep_calls.append((pattern, path, include))
        return [GrepMatch(path="app.py", line_number=3, line="print('x')")]


class LocalPathFileSystem(FakeFileSystem):
    async def write_file(self, path: str, content: str) -> WriteResult:
        self.write_calls.append((path, content))
        return WriteResult(chars_written=len(content), path=path)


class PlanEditFileSystem(FakeFileSystem):
    def __init__(self, content: str) -> None:
        super().__init__()
        self.content = content
        self.checksum = "plan-sum-1"

    async def read_file(
        self,
        path: str,
        *,
        offset: int = 0,
        limit: int | None = None,
    ) -> ReadResult:
        self.read_calls.append((path, offset, limit))
        if Path(path).name == "PLAN.yaml":
            return ReadResult(
                self.content,
                self.checksum,
                len(self.content.splitlines()),
            )
        return await super().read_file(path, offset=offset, limit=limit)

    async def write_file(self, path: str, content: str) -> WriteResult:
        self.write_calls.append((path, content))
        if Path(path).name == "PLAN.yaml":
            self.content = content
            self.checksum = f"plan-sum-{len(self.write_calls) + 1}"
            return WriteResult(chars_written=len(content), path=path)
        return await super().write_file(path, content)

    async def edit_file(self, path: str, old: str, new: str) -> EditResult:
        self.edit_calls.append((path, old, new))
        if Path(path).name == "PLAN.yaml":
            self.content = self.content.replace(old, new, 1)
            self.checksum = "plan-sum-2"
            return EditResult(path=path)
        return await super().edit_file(path, old, new)


class SkillEditFileSystem(FakeFileSystem):
    def __init__(self, content: str) -> None:
        super().__init__()
        self.content = content
        self.checksum = "skill-sum-1"

    async def read_file(
        self,
        path: str,
        *,
        offset: int = 0,
        limit: int | None = None,
    ) -> ReadResult:
        self.read_calls.append((path, offset, limit))
        if Path(path).parts[-2:] == ("skill_data", "SKILL.md"):
            return ReadResult(
                self.content,
                self.checksum,
                len(self.content.splitlines()),
            )
        return await super().read_file(path, offset=offset, limit=limit)

    async def write_file(self, path: str, content: str) -> WriteResult:
        self.write_calls.append((path, content))
        if Path(path).parts[-2:] == ("skill_data", "SKILL.md"):
            self.content = content
            self.checksum = f"skill-sum-{len(self.write_calls) + 1}"
            return WriteResult(chars_written=len(content), path=path)
        return await super().write_file(path, content)

    async def edit_file(self, path: str, old: str, new: str) -> EditResult:
        self.edit_calls.append((path, old, new))
        if Path(path).parts[-2:] == ("skill_data", "SKILL.md"):
            self.content = self.content.replace(old, new, 1)
            self.checksum = "skill-sum-2"
            return EditResult(path=path)
        return await super().edit_file(path, old, new)


class FakeSkillRunner:
    def __init__(self) -> None:
        self.calls: list[tuple[Path, str, dict[str, Any], dict[str, Any] | None]] = []

    async def run_skill_tool(
        self,
        skill_dir: Path,
        tool_name: str,
        arguments: dict[str, Any],
        *,
        injections: dict[str, Any] | None = None,
    ) -> ToolResult:
        self.calls.append((skill_dir, tool_name, arguments, injections))
        return ToolResult(output=json.dumps({"value": 3}, ensure_ascii=False))


class CollectingHandler:
    def __init__(self) -> None:
        self.events: list[Event] = []

    def on_event(self, event: Event) -> None:
        self.events.append(event)


def _context(
    tmp_path: Path,
    handler: CollectingHandler | None = None,
    *,
    mode: str = "executing",
    max_turns: int | None = None,
) -> ToolCallContext:
    return ToolCallContext(
        session_id="s1",
        loop_name="root",
        cwd=str(tmp_path),
        max_turns=max_turns,
        event_handler=handler,
        mode=mode,
    )


def _write_skill(skills_dir: Path, dir_name: str, skill_name: str) -> None:
    skill_dir = skills_dir / dir_name
    skill_dir.mkdir(parents=True, exist_ok=True)
    (skill_dir / "SKILL.md").write_text(
        f"---\nname: {skill_name}\ndescription: 演示技能\n---\nbody\n",
        encoding="utf-8",
    )
    (skill_dir / "tools.py").write_text(
        """
from langchain_core.tools import tool


@tool("demo_tool")
def demo_tool(city: str) -> dict:
    \"\"\"Return a city payload.\"\"\"
    return {"city": city}


demo_tool.metadata = {"display_name": "演示工具"}
""".strip()
        + "\n",
        encoding="utf-8",
    )


def _valid_skill_md() -> str:
    return (
        "---\n"
        "name: skill_data\n"
        'description: "待完善"\n'
        "---\n\n"
        "## 何时使用\n\n"
        "（待完善）\n\n"
        "## 执行流程\n\n"
        "```mermaid\n"
        "flowchart TD\n"
        "    A[开始] --> B[待完善]\n"
        "    B --> C[结束]\n"
        "```\n"
    )


@pytest.mark.asyncio
async def test_bash_tool_provider_runs_foreground_and_background(tmp_path: Path) -> None:
    handler = CollectingHandler()
    runner = FakeCommandRunner()
    provider = BashToolProvider(runner)

    result = await provider.call_tool(
        "Bash",
        {
            "command": "printf hello",
            "timeout": 5000,
            "env": {"A": 1},
            "description": "print hello",
        },
        context=_context(tmp_path, handler),
    )
    bg_result = await provider.call_tool(
        "BgBash",
        {"command": "sleep 1", "task_id": "task-1", "description": "run task"},
        context=_context(tmp_path, handler),
    )

    assert json.loads(result.output)["output"] == "hello"
    assert json.loads(bg_result.output)["task_id"] == "task-1"
    assert runner.bg_calls == [
        ("sleep 1", str(tmp_path), "task-1", "run task")
    ]
    await asyncio.sleep(0)
    assert [event.type for event in handler.events] == ["bg:started", "bg:tasks_completed"]
    assert handler.events[-1].payload["description"] == "run task"


@pytest.mark.asyncio
@pytest.mark.parametrize("tool_name", ["Bash", "BgBash"])
async def test_bash_tool_provider_requires_description(
    tmp_path: Path,
    tool_name: str,
) -> None:
    provider = BashToolProvider(FakeCommandRunner())

    result = await provider.call_tool(
        tool_name,
        {"command": "printf hello"},
        context=_context(tmp_path),
    )

    assert result.is_error is True
    assert json.loads(result.output) == {"error": "description 参数必填"}


@pytest.mark.asyncio
async def test_bash_tool_provider_notifies_background_completion_callback(tmp_path: Path) -> None:
    runner = FakeCommandRunner()
    completed: list[tuple[str, dict[str, Any]]] = []
    provider = BashToolProvider(runner)

    await provider.call_tool(
        "BgBash",
        {"command": "sleep 1", "task_id": "task-1", "description": "run task"},
        context=ToolCallContext(
            session_id="s1",
            loop_name="root",
            cwd=str(tmp_path),
            on_background_task_completed=lambda session_id, status: completed.append(
                (session_id, status)
            ),
        ),
    )

    await asyncio.sleep(0)

    assert completed == [
        (
            "s1",
            {
                "id": "task-1",
                "task_id": "task-1",
                "command": "sleep 1",
                "description": "run task",
                "status": "done",
                "exit_code": 0,
                "elapsed_seconds": 0.1,
                "output_preview": ["done"],
            },
        )
    ]


@pytest.mark.asyncio
async def test_file_tool_provider_formats_read_and_edits_with_checksum(tmp_path: Path) -> None:
    provider = FileToolProvider(FakeFileSystem())

    read_result = await provider.call_tool("Read", {"file_path": "notes.txt"}, context=_context(tmp_path))
    write_result = await provider.call_tool(
        "Write",
        {"file_path": "written.txt", "content": "hello"},
        context=_context(tmp_path),
    )
    edit_result = await provider.call_tool(
        "Edit",
        {
            "file_path": "edited.txt",
            "old_string": "two",
            "new_string": "three",
            "expected_checksum": "sum-2",
        },
        context=_context(tmp_path),
    )
    ls_result = await provider.call_tool("Ls", {"path": "."}, context=_context(tmp_path))
    grep_result = await provider.call_tool("Grep", {"pattern": "print"}, context=_context(tmp_path))

    assert "1\talpha" in read_result.output
    assert "[checksum: sum-1]" in read_result.output
    assert write_result.metadata == {
        "path": "/tmp/written.txt",
        "chars_written": 5,
        "workspace_changed": True,
    }
    assert "[checksum: sum-3]" in edit_result.output
    assert edit_result.metadata == {
        "path": "/tmp/edited.txt",
        "checksum": "sum-3",
        "workspace_changed": True,
    }
    assert json.loads(ls_result.output)[0]["name"] == "src"
    grep_lines = grep_result.output.splitlines()
    assert grep_lines[0] == "搜索路径: 工作区根目录"
    assert json.loads(grep_lines[1])[0]["path"] == "app.py"


@pytest.mark.asyncio
async def test_file_tool_provider_returns_placeholder_for_images_when_disabled(tmp_path: Path) -> None:
    image_path = tmp_path / "photo.png"
    image_path.write_bytes(b"\x89PNG\r\n\x1a\nplaceholder")
    file_system = FakeFileSystem()
    provider = FileToolProvider(file_system, tool_result_image_mode="disabled")

    result = await provider.call_tool(
        "Read",
        {"file_path": "photo.png"},
        context=_context(tmp_path),
    )

    assert result.is_error is False
    assert "已读取图片:" in result.output
    assert "photo.png" in result.output
    assert "已禁用图片返回" in result.output
    assert result.extra_content is None
    assert file_system.read_calls == []


@pytest.mark.asyncio
async def test_file_tool_provider_write_emits_artifact_created_except_plan_yaml(tmp_path: Path) -> None:
    handler = CollectingHandler()
    provider = FileToolProvider(LocalPathFileSystem())

    result = await provider.call_tool(
        "Write",
        {"file_path": "written.txt", "content": "hello"},
        context=_context(tmp_path, handler),
    )
    plan_result = await provider.call_tool(
        "Write",
        {
            "file_path": "PLAN.yaml",
            "content": (
                "title: demo\n"
                "objective: ship it\n"
                "steps:\n"
                "  - label: first step\n"
            ),
        },
        context=_context(tmp_path, handler, mode="planning"),
    )

    assert result.metadata == {
        "path": str((tmp_path / "written.txt").resolve()),
        "chars_written": 5,
        "workspace_changed": True,
    }
    assert [event.type for event in handler.events] == ["artifact:created"]
    assert handler.events[0].payload == {
        "file_path": "written.txt",
        "content_type": "text/plain",
        "title": "written.txt",
        "content": "hello",
    }
    assert "解析结果: 共识别 1 个步骤" in plan_result.output


def test_file_tool_provider_list_tools_locks_read_write_edit_names() -> None:
    provider = FileToolProvider(FakeFileSystem())

    names = [tool.name for tool in provider.list_tools()]

    assert names[:3] == ["Read", "Write", "Edit"]
    assert "ReadFile" not in names
    assert "WriteFile" not in names
    assert "EditFile" not in names


@pytest.mark.asyncio
async def test_file_tool_provider_restricts_planning_writes_to_root_plan_yaml(tmp_path: Path) -> None:
    file_system = FakeFileSystem()
    provider = FileToolProvider(file_system)

    invalid_file = await provider.call_tool(
        "Write",
        {"file_path": "notes.txt", "content": "hello"},
        context=_context(tmp_path, mode="planning"),
    )
    invalid_path = await provider.call_tool(
        "Write",
        {"file_path": "plans/PLAN.yaml", "content": "hello"},
        context=_context(tmp_path, mode="planning"),
    )
    valid = await provider.call_tool(
        "Write",
        {
            "file_path": "PLAN.yaml",
            "content": (
                "title: demo\n"
                "objective: ship it\n"
                "steps:\n"
                "  - label: first step\n"
            ),
        },
        context=_context(tmp_path, mode="planning"),
    )

    assert json.loads(invalid_file.output)["error"].startswith("规划模式下只能写入")
    assert json.loads(invalid_path.output)["error"].startswith("PLAN.yaml 必须位于工作区根目录")
    assert file_system.write_calls == [
        (
            str((tmp_path / "PLAN.yaml").resolve()),
            "title: demo\nobjective: ship it\nsteps:\n- label: first step\n  id: '1'\n",
        )
    ]
    assert "解析结果: 共识别 1 个步骤" in valid.output
    assert "1. first step" in valid.output
    normalized_content = file_system.write_calls[0][1]
    assert valid.metadata == {
        "path": "/tmp/PLAN.yaml",
        "chars_written": len(normalized_content),
        "workspace_changed": True,
    }


@pytest.mark.asyncio
async def test_file_tool_provider_rejects_invalid_plan_yaml_in_planning_mode(tmp_path: Path) -> None:
    file_system = FakeFileSystem()
    provider = FileToolProvider(file_system)

    result = await provider.call_tool(
        "Write",
        {"file_path": "PLAN.yaml", "content": "title: demo\nobjective: \nsteps: []\n"},
        context=_context(tmp_path, mode="planning"),
    )

    assert result.is_error is True
    assert "PLAN.yaml 校验失败" in json.loads(result.output)["error"]
    assert file_system.write_calls == []


@pytest.mark.asyncio
async def test_file_tool_provider_rolls_back_invalid_plan_yaml_edit_in_planning_mode(
    tmp_path: Path,
) -> None:
    original = "title: demo\nobjective: ship it\nsteps:\n  - label: first step\n"
    file_system = PlanEditFileSystem(original)
    provider = FileToolProvider(file_system)

    result = await provider.call_tool(
        "Edit",
        {
            "file_path": "PLAN.yaml",
            "old_string": "objective: ship it",
            "new_string": "objective: ",
            "expected_checksum": "plan-sum-1",
        },
        context=_context(tmp_path, mode="planning"),
    )

    assert result.is_error is True
    assert "已回滚本次编辑" in json.loads(result.output)["error"]
    assert file_system.content == original
    assert file_system.write_calls == [(str((tmp_path / "PLAN.yaml").resolve()), original)]


@pytest.mark.asyncio
async def test_skill_tool_provider_lists_and_runs_skill_tools(tmp_path: Path) -> None:
    builtin_dir = tmp_path / "skills"
    _write_skill(builtin_dir, "demo", "demo")
    registry = SkillRegistry(builtin_dir, registry_url="")
    runner = FakeSkillRunner()
    provider = SkillToolProvider(registry, runner)

    search_result = await provider.call_tool(
        "SearchSkills",
        {"query": "演示"},
        context=_context(tmp_path),
    )
    content_result = await provider.call_tool(
        "GetSkillContent",
        {"skill_id": "demo"},
        context=_context(tmp_path),
    )
    list_result = await provider.call_tool(
        "ListSkillTools",
        {"skill_id": "demo"},
        context=_context(tmp_path),
    )
    run_result = await provider.call_tool(
        "RunSkillTool",
        {"skill_id": "demo", "tool_name": "demo_tool", "args": {"city": "shanghai"}},
        context=_context(tmp_path),
    )

    assert json.loads(search_result.output)["results"][0] == {
        "skill_id": "demo",
        "description": "演示技能",
    }
    assert json.loads(content_result.output)["skill_id"] == "demo"
    assert json.loads(list_result.output)["tools"][0]["display_name"] == "演示工具"
    assert json.loads(run_result.output)["result"] == {"value": 3}
    assert run_result.metadata == {"workspace_changed": True}
    assert runner.calls[0][1] == "demo_tool"
    assert runner.calls[0][3]["session_dir"] == str(tmp_path)
    assert runner.calls[0][3]["_sandbox_type"] == "default"


@pytest.mark.asyncio
async def test_skill_tool_provider_resolves_session_skill_from_subdir(tmp_path: Path) -> None:
    session_skill_dir = tmp_path / ".agent" / "skills" / "session-demo"
    _write_skill(tmp_path / ".agent" / "skills", "session-demo", "session-demo")
    runner = FakeSkillRunner()
    provider = SkillToolProvider(SkillRegistry(tmp_path / "skills", registry_url=""), runner)

    subdir = tmp_path / "work" / "nested"
    subdir.mkdir(parents=True, exist_ok=True)

    result = await provider.call_tool(
        "RunSkillTool",
        {"skill_id": "session-demo", "tool_name": "demo_tool", "args": {"city": "shanghai"}},
        context=_context(subdir),
    )

    assert result.is_error is False
    assert runner.calls[0][0] == session_skill_dir
    assert runner.calls[0][3]["session_dir"] == str(tmp_path)


@pytest.mark.asyncio
async def test_builtin_tool_provider_excludes_artifact_and_reads_plan(tmp_path: Path) -> None:
    handler = CollectingHandler()
    provider = BuiltinToolProvider()
    (tmp_path / "PLAN.yaml").write_text("title: demo\n", encoding="utf-8")
    tool_names = [tool.name for tool in provider.list_tools()]

    ask_result = await provider.call_tool(
        "AskUserQuestion",
        {
            "questions": [
                {
                    "question": "继续吗？",
                    "options": [
                        {"label": "继续", "description": "继续执行"},
                        {"label": "停止", "description": "停止执行"},
                    ],
                }
            ]
        },
        context=_context(tmp_path, handler),
    )
    exit_result = await provider.call_tool("ExitPlanMode", {}, context=_context(tmp_path, handler))

    assert tool_names == [
        "AskUserQuestion",
        "ExitPlanMode",
        "ListSessions",
        "GetSessionHistory",
    ]
    assert json.loads(ask_result.output)["questions"][0]["question"] == "继续吗？"
    assert handler.events == []
    assert json.loads(exit_result.output)["plan"] == "title: demo\n"


@pytest.mark.asyncio
async def test_builtin_tool_provider_lists_only_current_user_sessions(tmp_path: Path) -> None:
    session_manager = SessionManager(tmp_path / "workspace")
    session_manager.create_session("s1", "当前会话", user_id="user-1")
    session_manager.create_session("s2", "第二个会话", user_id="user-1")
    session_manager.create_session("s3", "其他用户会话", user_id="user-2")
    session_manager.index.update_status("s1", session_manager.index.get("s1").status)

    provider = BuiltinToolProvider(session_manager)
    result = await provider.call_tool(
        "ListSessions",
        {"limit": 2, "offset": 0},
        context=ToolCallContext(
            session_id="s1",
            loop_name="root",
            cwd=str(tmp_path),
        ),
    )

    payload = json.loads(result.output)
    assert [item["session_id"] for item in payload["sessions"]] == ["s1", "s2"]
    assert [item["intent"] for item in payload["sessions"]] == ["当前会话", "第二个会话"]


@pytest.mark.asyncio
async def test_builtin_tool_provider_reads_filtered_session_history(tmp_path: Path) -> None:
    session_manager = SessionManager(tmp_path / "workspace")
    session_manager.create_session("s1", "当前会话", user_id="user-1")
    session_manager.create_session("s2", "目标会话", user_id="user-1")
    session_manager.create_session("s3", "其他用户会话", user_id="user-2")

    history = session_manager.history_store("s2")
    history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "user", "content": "第一条用户消息"},
        }
    )
    history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {
                "role": "assistant",
                "content": "先分析一下",
                "tool_calls": [
                    {
                        "id": "call-1",
                        "function": {
                            "name": "builtin:ListSessions",
                            "arguments": json.dumps({"limit": 20}, ensure_ascii=False),
                        },
                    }
                ],
            },
        }
    )
    history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {
                "role": "tool",
                "tool_call_id": "call-1",
                "content": "x" * 2200,
            },
        }
    )
    history.append({"kind": "planning_enter", "loop_name": "root"})
    history.append(
        {
            "kind": "ask_user_answer",
            "loop_name": "root",
            "data": {"agent_id": "agent-1", "answer": "用户补充说明"},
        }
    )
    history.append({"kind": "planning_exit", "loop_name": "root", "data": {}})

    provider = BuiltinToolProvider(session_manager)
    result = await provider.call_tool(
        "GetSessionHistory",
        {"session_id": "s2"},
        context=ToolCallContext(
            session_id="s1",
            loop_name="root",
            cwd=str(tmp_path),
        ),
    )
    denied = await provider.call_tool(
        "GetSessionHistory",
        {"session_id": "s3"},
        context=ToolCallContext(
            session_id="s1",
            loop_name="root",
            cwd=str(tmp_path),
        ),
    )

    payload = json.loads(result.output)
    assert [item["type"] for item in payload["messages"]] == [
        "user",
        "assistant",
        "tool_call",
        "tool_result",
        "ask_user_answer",
    ]
    assert payload["messages"][2]["arguments"] == {"limit": 20}
    assert payload["messages"][3]["tool_name"] == "builtin:ListSessions"
    assert payload["messages"][3]["content"].startswith("x" * 800)
    assert payload["messages"][3]["content"].endswith("x" * 800)
    assert "...[已截断]..." in payload["messages"][3]["content"]
    assert payload["messages"][4]["content"] == "用户补充说明"
    assert json.loads(denied.output)["error"] == "无权访问该会话"
    assert denied.is_error is True


@pytest.mark.asyncio
async def test_builtin_tool_provider_reads_full_history_across_rewinds(
    tmp_path: Path,
) -> None:
    session_manager = SessionManager(tmp_path / "workspace")
    session_manager.create_session("s1", "当前会话", user_id="user-1")
    session_manager.create_session("s2", "带回溯的会话", user_id="user-1")

    history = session_manager.history_store("s2")
    user_entry_id = history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "user", "content": "原始需求"},
        }
    )
    history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "assistant", "content": "原始方案"},
        }
    )
    history.checkout(user_entry_id, "before")
    history.append(
        {
            "kind": "message",
            "loop_name": "root",
            "message": {"role": "user", "content": "回溯后的新需求"},
        }
    )

    provider = BuiltinToolProvider(session_manager)
    result = await provider.call_tool(
        "GetSessionHistory",
        {"session_id": "s2"},
        context=ToolCallContext(
            session_id="s1",
            loop_name="root",
            cwd=str(tmp_path),
        ),
    )

    payload = json.loads(result.output)
    assert [item["content"] for item in payload["messages"]] == [
        "原始需求",
        "原始方案",
        "回溯后的新需求",
    ]


@pytest.mark.asyncio
async def test_fork_tool_provider_passes_subset_registry() -> None:
    captured: list[ForkRequest] = []

    async def spawn(request: ForkRequest) -> ToolResult:
        captured.append(request)
        assert request.tool_registry is not None
        assert request.tool_registry.list_runtime_names() == ["bash:Bash"]
        return ToolResult(output="child done")

    registry = ToolRegistry()
    registry.register(type("BashProvider", (), {
        "name": "bash",
        "list_tools": lambda self: [ToolSpec(name="Bash", display_name="执行命令", description="", parameters={})],
        "call_tool": lambda self, tool_name, arguments, *, context: ToolResult(output="ok"),
    })())
    fork_provider = ForkToolProvider(spawn, tool_registry=registry)
    registry.register(fork_provider)

    result = await fork_provider.call_tool(
        "Agent",
        {"description": "执行子任务", "prompt": "分析日志"},
        context=_context(Path.cwd(), max_turns=12),
    )

    assert result.output == "child done"
    assert captured[0].description == "执行子任务"
    assert captured[0].max_turns == 12


@pytest.mark.asyncio
async def test_fork_tool_provider_looks_up_plan_tracker_by_session() -> None:
    captured: list[ForkRequest] = []
    trackers = {"s1": object(), "s2": object()}

    async def spawn(request: ForkRequest) -> ToolResult:
        captured.append(request)
        return ToolResult(output="child done")

    fork_provider = ForkToolProvider(
        spawn,
        get_plan_tracker=lambda session_id: trackers.get(session_id),
    )

    await fork_provider.call_tool(
        "Agent",
        {"description": "执行子任务", "prompt": "分析日志"},
        context=_context(Path.cwd()),
    )

    assert captured[0].plan_progress_tracker is trackers["s1"]

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

from blade_agent.core.events import Event
from blade_agent.core.protocols.execution import (
    EditResult,
    ExecuteResult,
    GrepMatch,
    LsEntry,
    ReadResult,
    WriteResult,
)
from blade_agent.core.runtime.types import ToolCallContext, ToolResult


class FakeCommandRunner:
    def __init__(self) -> None:
        self.run_calls: list[tuple[str, str, float, dict[str, str] | None]] = []
        self.bg_calls: list[tuple[str, str, str | None, str, dict[str, str] | None]] = []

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
        env: dict[str, str] | None = None,
        on_complete=None,
    ) -> str:
        self.bg_calls.append((command, cwd, task_id, description, env))
        if on_complete is not None:
            asyncio.get_running_loop().call_soon(
                on_complete,
                {
                    "id": task_id or "BG01",
                    "task_id": task_id or "BG01",
                    "command": command,
                    "description": description,
                    "status": "done",
                    "exit_code": 0,
                    "elapsed_seconds": 0.1,
                    "output_preview": ["done"],
                },
            )
        return task_id or "BG01"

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
        self.confined_write_calls: list[tuple[str, str, str]] = []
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

    async def read_file_bytes(self, path: str) -> bytes:
        name = Path(path).name
        if name == "photo.png":
            return b"\x89PNG\r\n\x1a\nplaceholder"
        return self._reads[name].content.encode("utf-8")

    async def write_file(self, path: str, content: str) -> WriteResult:
        self.write_calls.append((path, content))
        name = Path(path).name
        checksum = "sum-3" if name == "edited.txt" else f"sum-{len(self.write_calls) + 1}"
        self._reads[name] = ReadResult(content, checksum, len(content.splitlines()))
        return WriteResult(chars_written=len(content), path=f"/tmp/{Path(path).name}")

    async def write_file_confined(
        self,
        path: str,
        content: str,
        *,
        root: str,
    ) -> WriteResult:
        self.confined_write_calls.append((path, content, root))
        return await self.write_file(path, content)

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
        env: dict | None = None,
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
    multimodal_policy: Any | None = None,
) -> ToolCallContext:
    return ToolCallContext(
        session_id="s1",
        loop_name="root",
        cwd=str(tmp_path),
        max_turns=max_turns,
        event_handler=handler,
        mode=mode,
        multimodal_policy=multimodal_policy,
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

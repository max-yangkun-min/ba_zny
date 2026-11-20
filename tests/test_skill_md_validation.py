"""Tests for SKILL.md validation in FileToolProvider."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from blade_agent.core.protocols.execution import (
    EditResult,
    GrepMatch,
    LsEntry,
    ReadResult,
    WriteResult,
)
from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.tool_host import FileToolProvider
from blade_agent.host.tool_host.file_ops import _validate_skill_md
from blade_agent.host.tool_host._plan_skill_validators import validate_skill_flow


class _FakeFileSystem:
    def __init__(self) -> None:
        self.read_calls: list[tuple[str, int, int | None]] = []
        self.write_calls: list[tuple[str, str]] = []
        self.edit_calls: list[tuple[str, str, str]] = []
        self._edited = False
        self._reads = {
            "notes.txt": ReadResult("alpha\nbeta\n", "sum-1", 2),
            "edited.txt": ReadResult("one\ntwo\n", "sum-2", 2),
        }

    async def read_file(self, path: str, *, offset: int = 0, limit: int | None = None) -> ReadResult:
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
        return [LsEntry(name="src", is_dir=True, size=0), LsEntry(name="app.py", is_dir=False, size=12)]

    async def grep(self, pattern: str, *, path: str = ".", include: str | None = None) -> list[GrepMatch]:
        del pattern, path, include
        return [GrepMatch(path="app.py", line_number=3, line="print('x')")]


class _LocalPathFileSystem(_FakeFileSystem):
    async def write_file(self, path: str, content: str) -> WriteResult:
        self.write_calls.append((path, content))
        return WriteResult(chars_written=len(content), path=path)


class _SkillEditFileSystem(_FakeFileSystem):
    def __init__(self, content: str) -> None:
        super().__init__()
        self.content = content
        self.checksum = "skill-sum-1"

    async def read_file(self, path: str, *, offset: int = 0, limit: int | None = None) -> ReadResult:
        self.read_calls.append((path, offset, limit))
        if Path(path).parts[-2:] == ("skill_data", "SKILL.md"):
            return ReadResult(self.content, self.checksum, len(self.content.splitlines()))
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


def _context(cwd: Path, mode: str = "executing") -> ToolCallContext:
    return ToolCallContext(session_id="s1", loop_name="root", cwd=str(cwd), mode=mode)


def _display_path(tmp_path: Path, relative_path: str) -> str:
    return f"/root/智能助手工作空间/{tmp_path.name}/{relative_path}"


@pytest.mark.parametrize(
    ("content", "expected_error"),
    [
        (_valid_skill_md(), None),
        ("---\nname: example\ndescription: 简介\n---\n", None),
        (_valid_skill_md().replace("B[待完善]", 'B["待完善"]'), None),
        ("# no frontmatter\n", "SKILL.md 缺少 YAML frontmatter"),
        ('---\nname: example\ndescription: "bad" quote"\n---\n', "SKILL.md 的 YAML frontmatter 不合法"),
        ("---\nname: example\ndescription: false\n---\n", "description 必须是非空字符串"),
        (_valid_skill_md() + "文" * 20000, "超过 Read 的 20000 字符上限"),
    ],
    ids=["workflow", "frontmatter-only", "quoted-mermaid", "missing", "yaml", "type", "read-limit"],
)
def test_validate_skill_md(content: str, expected_error: str | None) -> None:
    summary, error = _validate_skill_md(content)
    if expected_error is None:
        assert error is None
    else:
        assert error is not None
        assert expected_error in error
    if expected_error is None:
        assert summary is not None
        assert "技能名称" in summary
    else:
        assert summary is None


@pytest.mark.asyncio
async def test_rejects_invalid_skill_md_write(tmp_path: Path) -> None:
    provider = FileToolProvider(_FakeFileSystem())
    result = await provider.call_tool(
        "Write",
        {"file_path": "skill_data/SKILL.md", "content": "---\nname: skill_data\n---\n"},
        context=_context(tmp_path),
    )
    assert result.is_error is True
    assert "description 必须是非空字符串" in json.loads(result.output)["error"]


@pytest.mark.asyncio
async def test_appends_skill_validation_feedback_on_write(
    tmp_path: Path,
    sandbox_tag_backing,
) -> None:
    tag_requests = sandbox_tag_backing(f"/root/智能助手工作空间/{tmp_path.name}")
    provider = FileToolProvider(_LocalPathFileSystem())
    result = await provider.call_tool(
        "Write",
        {"file_path": "skill_data/SKILL.md", "content": _valid_skill_md()},
        context=_context(tmp_path),
    )
    assert result.is_error is False
    assert "解析结果: 技能名称 skill_data" in result.output
    assert tag_requests == [(_display_path(tmp_path, "skill_data/SKILL.md"), ["AI 生成"])]


@pytest.mark.asyncio
async def test_rolls_back_invalid_skill_md_edit(tmp_path: Path) -> None:
    original = _valid_skill_md()
    file_system = _SkillEditFileSystem(original)
    provider = FileToolProvider(file_system)
    result = await provider.call_tool(
        "Edit",
        {
            "path": "skill_data/SKILL.md",
            "edits": [{"old_text": "name: skill_data", "new_text": "name: false"}],
            "expected_checksum": "skill-sum-1",
        },
        context=_context(tmp_path),
    )
    assert result.is_error is True
    assert "已回滚本次编辑" in json.loads(result.output)["error"]
    assert file_system.content == original
    assert file_system.write_calls == [
        (
            _display_path(tmp_path, "skill_data/SKILL.md"),
            original.replace("name: skill_data", "name: false", 1),
        ),
        (_display_path(tmp_path, "skill_data/SKILL.md"), original),
    ]


def test_app_dev_skills_stay_within_the_file_read_threshold() -> None:
    """超过 Read 的大文件阈值时智能体永远读不到正文，只会收到"请用 rg 查询"。"""
    from blade_agent.host.tool_host._file_read_guidance import _LARGE_TEXT_THRESHOLD

    app_dev = Path("host/src/blade_agent/host/solutions/builtin/app-dev")

    for path in sorted((app_dev / "skills").glob("*/SKILL.md")):
        text = path.read_text(encoding="utf-8").removesuffix("\n")
        numbered = len(text) + 7 * (text.count("\n") + 1) + len("\n\n[checksum: ]") + 32
        limit = 13_000 if path.parent.name in {"deploy", "pocketbase"} else _LARGE_TEXT_THRESHOLD
        assert numbered < limit, f"{path} 已超标：{numbered}"


@pytest.mark.asyncio
async def test_rejects_invalid_flow_yaml_write(tmp_path: Path) -> None:
    provider = FileToolProvider(_FakeFileSystem())
    result = await provider.call_tool(
        "Write",
        {"file_path": "skill_data/flows/main.yaml", "content": "steps:\n  - type: agent\n    prompt: 问用户 {{later}}\n"},
        context=_context(tmp_path),
    )
    assert result.is_error is True
    assert "main.yaml 不合法" in json.loads(result.output)["error"]
    bad_name = await provider.call_tool(
        "Write",
        {"file_path": "skill_data/flows/Main.yaml", "content": "steps: []\n"},
        context=_context(tmp_path),
    )
    assert bad_name.is_error is True and "流程文件名不合法" in json.loads(bad_name.output)["error"]


@pytest.mark.asyncio
async def test_appends_flow_feedback_on_write(tmp_path: Path) -> None:
    provider = FileToolProvider(_LocalPathFileSystem())
    result = await provider.call_tool(
        "Write",
        {
            "file_path": "skill_data/flows/main.yaml",
            "content": "steps:\n  - type: command\n    command: date\n  - type: agent\n    prompt: '用 {{s1}} 写周报'\n",
        },
        context=_context(tmp_path),
    )
    assert result.is_error is False
    assert "流程校验通过: main.yaml 是技能主体" in result.output and "共 2 步" in result.output


def test_flow_validator_survives_deep_nesting_and_size_cap() -> None:
    from blade_agent.host.resources.limits import LIMITS

    deep = "steps: " + "[" * 3000 + "]" * 3000
    _, error = validate_skill_flow(Path("skill_data/flows/main.yaml"), deep)
    assert error is not None and "YAML" in error
    _, error = validate_skill_flow(Path("skill_data/flows/main.yaml"), "#" * (LIMITS.flow_file_bytes + 1))
    assert error is not None and "KiB" in error

from __future__ import annotations

import asyncio
import base64
import json
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from blade_agent.core.protocols.execution import ExecChunk, ExecuteResult, WriteResult
from blade_agent.core.runtime.types import ToolCallContext
from blade_agent.host.orchestrator.multimodal_policy import MultimodalPolicy
from blade_agent.host.paths import register_user_home_path
from blade_agent.host.tool_intent import TOOL_INTENT_DESCRIPTION
from blade_agent.host.tool_host import file_ops
from blade_agent.host.tool_host._plan_skill_validators import (
    validate_planning_write_path,
)
from blade_agent.host.tool_host import (
    BashToolProvider,
    BuiltinToolProvider,
    FileToolProvider,
    ForkToolProvider,
    WebAccessConfig,
    WebFetchProvider,
    SearchToolProvider,
    SkillReadToolProvider,
)
from blade_agent.host.tool_host.headless import (
    HEADLESS_RESULT_DESCRIPTION,
    SubmitResultToolProvider,
)

from ._tool_providers_helpers import (
    CollectingHandler,
    FakeCommandRunner,
    FakeFileSystem,
    LocalPathFileSystem,
    PlanEditFileSystem,
    _context,
)


def _display_path(tmp_path: Path, relative_path: str = "") -> str:
    base = f"/root/智能助手工作空间/{tmp_path.name}"
    return f"{base}/{relative_path}" if relative_path else base


_ONE_BY_ONE_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII="
)


class RootedBytesFileSystem(LocalPathFileSystem):
    def __init__(self, root: Path) -> None:
        super().__init__()
        self.root = root

    async def read_file_bytes(self, path: str) -> bytes:
        return (self.root / Path(path).name).read_bytes()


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
            "description": "打印问候",
        },
        context=_context(tmp_path, handler),
    )
    bg_result = await provider.call_tool(
        "BgBash",
        {"command": "sleep 1", "description": "运行任务"},
        context=_context(tmp_path, handler),
    )

    assert json.loads(result.output)["output"] == "hello"
    bg_payload = json.loads(bg_result.output)
    assert bg_payload == {
        "task_id": "BG01",
        "status": "running",
        "description": "运行任务",
        "cwd": bg_payload["cwd"],
    }
    assert bg_result.metadata == {"task_id": "BG01"}
    bg_env = {"BLADE_TOOL_DESCRIPTION": "运行任务"}
    assert runner.bg_calls == [
        ("sleep 1", bg_payload["cwd"], None, "运行任务", bg_env)
    ]
    await asyncio.sleep(0)
    assert [event.type for event in handler.events] == ["bg:started", "bg:tasks_completed"]
    assert handler.events[-1].payload["description"] == "运行任务"




@pytest.mark.asyncio
async def test_bash_tool_reports_workspace_change_from_platform_command(
    tmp_path: Path,
) -> None:
    runner = FakeCommandRunner()
    provider = BashToolProvider(runner)
    current_workspace = str(tmp_path)
    context = replace(
        _context(tmp_path),
        cwd_resolver=lambda: current_workspace,
    )

    current_workspace = "/root/projects/readable-app"
    result = await provider.call_tool(
        "Bash",
        {
            "command": "blade project create /root/projects/readable-app",
            "description": "创建项目",
        },
        context=context,
    )

    assert result.metadata == {
        "exit_code": 0,
        "workspace_changed": True,
        "workspace_path_changed": True,
    }


@pytest.mark.asyncio
async def test_tools_keep_project_workspace_path_after_session_becomes_project(
    tmp_path: Path,
) -> None:
    register_user_home_path(tmp_path)
    project_root = tmp_path / "projects" / "shift-scheduler"
    project_root.mkdir(parents=True)
    context = replace(
        _context(tmp_path),
        cwd="/root/projects/shift-scheduler",
        workspace_root=str(project_root),
    )
    runner = FakeCommandRunner()
    file_system = FakeFileSystem()

    await BashToolProvider(runner).call_tool(
        "Bash",
        {"command": "pwd", "description": "查看项目目录"},
        context=context,
    )
    await FileToolProvider(file_system).call_tool(
        "Ls",
        {"description": "列出项目文件"},
        context=context,
    )

    assert runner.run_calls[0][1] == "/root/projects/shift-scheduler"
    assert file_system.list_calls == ["/root/projects/shift-scheduler"]


@pytest.mark.asyncio
async def test_python_file_tool_expands_session_path_variable(tmp_path: Path) -> None:
    register_user_home_path(tmp_path)
    project_root = tmp_path / "projects" / "shift-scheduler"
    project_root.mkdir(parents=True)
    context = replace(
        _context(tmp_path),
        cwd="/root/projects/shift-scheduler",
        workspace_root=str(project_root),
    )
    file_system = FakeFileSystem()
    provider = FileToolProvider(
        file_system,
        env_resolver=lambda _session_id, _skill_id: {
            "PROJECT_DIR": "/root/projects/shift-scheduler"
        },
    )
    result = await provider.call_tool(
        "Ls", {"description": "列出项目文件", "path": "${PROJECT_DIR}"}, context=context
    )
    assert not result.is_error
    assert file_system.list_calls == ["/root/projects/shift-scheduler"]

    runner = FakeCommandRunner()
    bash = BashToolProvider(runner, env_resolver=lambda _session_id, _skill_id: {})
    result = await bash.call_tool(
        "Bash",
        {
            "description": "查看项目目录",
            "command": "pwd",
            "cwd": "$PROJECT_DIR",
            "env": {"PROJECT_DIR": "/root/projects/shift-scheduler"},
        },
        context=context,
    )
    assert not result.is_error
    assert runner.run_calls[0][1] == "/root/projects/shift-scheduler"


class StreamingCommandRunner(FakeCommandRunner):
    async def run_command(
        self,
        command: str,
        *,
        cwd: str = ".",
        timeout: float = 120,
        env: dict[str, str] | None = None,
    ) -> ExecuteResult:  # pragma: no cover - stream path should be used
        raise AssertionError("streaming context should use run_command_stream")

    async def run_command_stream(
        self,
        command: str,
        *,
        cwd: str = ".",
        timeout: float = 120,
        env: dict[str, str] | None = None,
    ):
        self.run_calls.append((command, cwd, timeout, env))
        yield ExecChunk(kind="stdout", data="hello")
        yield ExecChunk(kind="stderr", data=" warn")
        yield ExecChunk(kind="stdout", data="\n")
        yield ExecChunk(kind="end", exit_code=0, timed_out=False)


@pytest.mark.asyncio
async def test_bash_tool_provider_streams_foreground_tool_result(tmp_path: Path) -> None:
    handler = CollectingHandler()
    runner = StreamingCommandRunner()
    provider = BashToolProvider(runner)
    context = replace(_context(tmp_path, handler), tool_call_id="call-1")

    result = await provider.call_tool(
        "Bash",
        {
            "command": "printf hello",
            "timeout": 5000,
            "description": "打印问候",
        },
        context=context,
    )

    assert json.loads(result.output)["output"] == "hello warn\n"
    assert result.is_error is False
    assert [event.type for event in handler.events] == [
        "tool:result:delta",
        "tool:result:delta",
        "tool:result:delta",
    ]
    assert [event.payload["content"] for event in handler.events] == ["hello", " warn", "\n"]
    assert handler.events[1].payload["stream"] == "stderr"


def test_bash_tool_description_schema_uses_shared_intent_copy() -> None:
    provider = BashToolProvider(FakeCommandRunner())
    specs = {tool.name: tool for tool in provider.list_tools()}

    bash_description = specs["Bash"].parameters["properties"]["description"]["description"]
    bash_command = specs["Bash"].parameters["properties"]["command"]["description"]
    bg_description = specs["BgBash"].parameters["properties"]["description"]["description"]
    bg_command = specs["BgBash"].parameters["properties"]["command"]["description"]

    assert list(specs["Bash"].parameters["properties"])[:2] == ["description", "command"]
    assert specs["Bash"].parameters["required"] == ["description", "command"]
    assert list(specs["BgBash"].parameters["properties"])[:2] == ["description", "command"]
    assert specs["BgBash"].parameters["required"] == ["description", "command"]
    assert bash_description == TOOL_INTENT_DESCRIPTION
    assert "禁止使用 shell 后台操作符 &" in bash_command
    assert "必须改用 BgBash" in bash_command
    assert bg_description == TOOL_INTENT_DESCRIPTION
    assert "task_id" not in specs["BgBash"].parameters["properties"]
    assert "不要在命令末尾添加 &" in bg_command
    assert "追踪状态和日志" in bg_command


def test_shared_intent_copy_requires_observation_before_decision() -> None:
    assert "先写已经观察、发现或确认的事实" in TOOL_INTENT_DESCRIPTION
    assert "再写因此作出的下一步决定" in TOOL_INTENT_DESCRIPTION
    assert "观察或发现 → 决策" in TOOL_INTENT_DESCRIPTION
    assert "不要写成“行动 → 目的”" in TOOL_INTENT_DESCRIPTION
    assert "不要编造尚未获得的结果" in TOOL_INTENT_DESCRIPTION


def test_edit_tool_uses_replace_edits_schema() -> None:
    provider = FileToolProvider(FakeFileSystem())
    specs = {tool.name: tool for tool in provider.list_tools()}

    edit_spec = specs["Edit"]
    edit_properties = edit_spec.parameters["properties"]

    assert edit_spec.parameters["required"] == ["description", "file_path", "edits"]
    assert list(edit_properties)[:3] == ["description", "file_path", "edits"]
    assert "追加、前置、按行插入、正则替换请使用 Bash/sed" in edit_spec.description
    assert edit_properties["description"]["description"] == TOOL_INTENT_DESCRIPTION
    assert "file_path" in edit_properties
    assert "edits" in edit_properties
    assert "old_string" not in edit_properties


def test_edit_tool_spells_out_empty_new_text_for_deletion() -> None:
    """删除文本时智能体容易省略 new_text，说明里必须给出空字符串规则和示例。"""
    provider = FileToolProvider(FakeFileSystem())
    specs = {tool.name: tool for tool in provider.list_tools()}

    edit_spec = specs["Edit"]
    edits = edit_spec.parameters["properties"]["edits"]
    item_properties = edits["items"]["properties"]

    assert "删除一段文本时把 new_text 设为空字符串" in edit_spec.description
    assert '删除 old_text 时必须传空字符串 ""' in item_properties["new_text"]["description"]
    assert '"new_text": ""' in item_properties["new_text"]["description"]
    assert edits["items"]["required"] == ["old_text", "new_text"]
    assert "任意一项缺少必填字段都会导致整批替换失败" in edits["description"]


def test_file_tools_put_description_first_in_schema() -> None:
    provider = FileToolProvider(FakeFileSystem())
    specs = {tool.name: tool for tool in provider.list_tools()}

    assert list(specs["Read"].parameters["properties"])[:2] == ["description", "file_path"]
    assert specs["Read"].parameters["required"] == ["description", "file_path"]
    assert (
        specs["Read"].parameters["properties"]["description"]["description"]
        == TOOL_INTENT_DESCRIPTION
    )

    assert list(specs["Write"].parameters["properties"])[:3] == [
        "description",
        "file_path",
        "content",
    ]
    assert specs["Write"].parameters["required"] == ["description", "file_path", "content"]
    assert (
        specs["Write"].parameters["properties"]["description"]["description"]
        == TOOL_INTENT_DESCRIPTION
    )


def test_all_builtin_tool_descriptions_use_shared_intent_copy() -> None:
    providers = [
        BashToolProvider(FakeCommandRunner()),
        FileToolProvider(FakeFileSystem()),
        BuiltinToolProvider(enable_html_render_tool=True),
        ForkToolProvider(lambda _: ""),
        SearchToolProvider(lambda: WebAccessConfig(api_key="search-key")),
        SkillReadToolProvider(lambda: None),
        WebFetchProvider(lambda: WebAccessConfig(api_key="search-key")),
    ]

    specs = [spec for provider in providers for spec in provider.list_tools()]

    assert len(specs) == 15
    for spec in specs:
        if spec.name == "update_plan":
            assert "description" not in spec.parameters["properties"]
            continue
        description_schema = spec.parameters["properties"]["description"]
        assert description_schema["description"] == TOOL_INTENT_DESCRIPTION, spec.name


def test_submit_result_description_explains_final_task_summary() -> None:
    spec = SubmitResultToolProvider().list_tools()[0]

    description_schema = spec.parameters["properties"]["description"]
    assert description_schema["description"] == HEADLESS_RESULT_DESCRIPTION
    assert description_schema["description"] != TOOL_INTENT_DESCRIPTION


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
    error = json.loads(result.output)["error"]
    assert error.startswith("description 参数必填")


@pytest.mark.asyncio
async def test_bash_tool_provider_rejects_shell_background_operator(tmp_path: Path) -> None:
    runner = FakeCommandRunner()
    provider = BashToolProvider(runner)

    result = await provider.call_tool(
        "Bash",
        {"command": "npm run dev &", "description": "启动服务"},
        context=_context(tmp_path),
    )

    assert result.is_error is True
    assert "改用 BgBash" in json.loads(result.output)["error"]
    assert runner.run_calls == []


@pytest.mark.asyncio
async def test_bash_tool_provider_rejects_compact_background_operator(tmp_path: Path) -> None:
    runner = FakeCommandRunner()
    result = await BashToolProvider(runner).call_tool(
        "Bash", {"command": "sleep 1&echo done", "description": "运行命令"},
        context=_context(tmp_path),
    )
    assert result.is_error is True
    assert runner.run_calls == []


@pytest.mark.asyncio
async def test_bg_bash_tool_provider_rejects_shell_background_operator(tmp_path: Path) -> None:
    runner = FakeCommandRunner()
    provider = BashToolProvider(runner)

    result = await provider.call_tool(
        "BgBash",
        {"command": "npm run dev &", "description": "启动服务"},
        context=_context(tmp_path),
    )

    assert result.is_error is True
    assert "不要在 command 中使用 `&`" in json.loads(result.output)["error"]
    assert runner.bg_calls == []


@pytest.mark.asyncio
async def test_bash_tool_provider_allows_non_background_ampersands(tmp_path: Path) -> None:
    runner = FakeCommandRunner()
    provider = BashToolProvider(runner)

    result = await provider.call_tool(
        "Bash",
        {"command": "printf hello && printf world 2>&1", "description": "打印内容"},
        context=_context(tmp_path),
    )

    assert result.is_error is False
    assert runner.run_calls[0][0] == "printf hello && printf world 2>&1"


@pytest.mark.asyncio
@pytest.mark.parametrize("command", [
    "cat > demo.js <<'JS'\nconst url = `http://site/?page=1&filter=yes`;\nJS\nnode demo.js",
    'curl "$(curl -s "$B/records?perPage=1&filter=ready")"',
])
async def test_bash_tool_provider_allows_ampersands_in_data(
    tmp_path: Path, command: str
) -> None:
    runner = FakeCommandRunner()
    result = await BashToolProvider(runner).call_tool(
        "Bash", {"command": command, "description": "检查数据"}, context=_context(tmp_path)
    )
    assert result.is_error is False
    assert runner.run_calls[0][0] == command


@pytest.mark.asyncio
async def test_bash_tool_provider_passes_tool_description_env(tmp_path: Path) -> None:
    runner = FakeCommandRunner()
    provider = BashToolProvider(runner)

    result = await provider.call_tool(
        "Bash",
        {"command": "blade browser read", "description": "读取页面"},
        context=_context(tmp_path),
    )

    payload = json.loads(result.output)
    assert runner.run_calls[0][0] == "blade browser read"
    assert payload["command"] == "blade browser read"
    assert runner.run_calls[0][3]["BLADE_TOOL_DESCRIPTION"] == "读取页面"


@pytest.mark.asyncio
async def test_bash_tool_provider_allows_user_env_to_override_tool_description(
    tmp_path: Path,
) -> None:
    runner = FakeCommandRunner()
    provider = BashToolProvider(runner)

    result = await provider.call_tool(
        "Bash",
        {
            "command": "echo hi",
            "description": "执行拖拽",
            "env": {"BLADE_TOOL_DESCRIPTION": "用户覆盖"},
        },
        context=_context(tmp_path),
    )

    payload = json.loads(result.output)
    assert runner.run_calls[0][0] == "echo hi"
    assert payload["command"] == "echo hi"
    assert runner.run_calls[0][3]["BLADE_TOOL_DESCRIPTION"] == "用户覆盖"


@pytest.mark.asyncio
async def test_bash_tool_provider_passes_tool_description_env_to_shell_lists(
    tmp_path: Path,
) -> None:
    runner = FakeCommandRunner()
    provider = BashToolProvider(runner)

    await provider.call_tool(
        "Bash",
        {"command": "blade browser read | cat", "description": "读取页面"},
        context=_context(tmp_path),
    )

    assert runner.run_calls[0][0] == "blade browser read | cat"
    assert runner.run_calls[0][3]["BLADE_TOOL_DESCRIPTION"] == "读取页面"


@pytest.mark.asyncio
async def test_bash_tool_provider_notifies_background_completion_callback(tmp_path: Path) -> None:
    runner = FakeCommandRunner()
    completed: list[tuple[str, dict[str, Any]]] = []
    provider = BashToolProvider(runner)

    await provider.call_tool(
        "BgBash",
        {"command": "sleep 1", "description": "运行任务"},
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

    assert runner.bg_calls[0][4]["BLADE_TOOL_DESCRIPTION"] == "运行任务"
    assert completed == [
        (
            "s1",
            {
                "id": "BG01",
                "task_id": "BG01",
                "command": "sleep 1",
                "description": "运行任务",
                "status": "done",
                "exit_code": 0,
                "elapsed_seconds": 0.1,
                "output_preview": ["done"],
            },
        )
    ]


@pytest.mark.asyncio
async def test_file_tool_provider_formats_read_and_edits_with_checksum(tmp_path: Path) -> None:
    (tmp_path / "notes.txt").write_text("", encoding="utf-8")
    (tmp_path / "edited.txt").write_text("", encoding="utf-8")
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
            "edits": [{"old_text": "two", "new_text": "three"}],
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
async def test_file_tool_provider_replaces_all_occurrences_when_requested(tmp_path: Path) -> None:
    file_system = FakeFileSystem()
    file_system._reads["app.py"] = file_system._reads["edited.txt"].__class__(
        "foo bar foo\n",
        "sum-app-1",
        1,
    )
    provider = FileToolProvider(file_system)

    result = await provider.call_tool(
        "Edit",
        {
            "path": "app.py",
            "edits": [{"old_text": "foo", "new_text": "qux", "all": True}],
            "expected_checksum": "sum-app-1",
        },
        context=_context(tmp_path),
    )

    assert result.is_error is False
    assert file_system.write_calls == [
        (
            _display_path(tmp_path, "app.py"),
            "qux bar qux\n",
        )
    ]
    assert "完成 2 处替换" in result.output


@pytest.mark.asyncio
async def test_file_tool_provider_rejects_empty_old_text_with_bash_append_hint(tmp_path: Path) -> None:
    provider = FileToolProvider(FakeFileSystem())

    result = await provider.call_tool(
        "Edit",
        {
            "path": "edited.txt",
            "edits": [{"old_text": "", "new_text": "tail\n"}],
            "expected_checksum": "sum-2",
        },
        context=_context(tmp_path),
    )

    assert result.is_error is True
    assert "追加文件请使用 Bash" in json.loads(result.output)["error"]


@pytest.mark.asyncio
async def test_file_tool_provider_deletes_text_with_empty_new_text(tmp_path: Path) -> None:
    file_system = FakeFileSystem()
    file_system._reads["app.py"] = file_system._reads["edited.txt"].__class__(
        "keep\ndrop me\ntail\n",
        "sum-app-1",
        3,
    )
    provider = FileToolProvider(file_system)

    result = await provider.call_tool(
        "Edit",
        {
            "path": "app.py",
            "edits": [{"old_text": "drop me\n", "new_text": ""}],
            "expected_checksum": "sum-app-1",
        },
        context=_context(tmp_path),
    )

    assert result.is_error is False
    assert file_system.write_calls == [(_display_path(tmp_path, "app.py"), "keep\ntail\n")]


@pytest.mark.asyncio
async def test_file_tool_provider_missing_new_text_error_shows_empty_string_rule(
    tmp_path: Path,
) -> None:
    """智能体想删除文本时常直接省略 new_text，报错必须直接给出修复方式。"""
    provider = FileToolProvider(FakeFileSystem())

    result = await provider.call_tool(
        "Edit",
        {
            "path": "edited.txt",
            "edits": [{"old_text": "two"}],
            "expected_checksum": "sum-2",
        },
        context=_context(tmp_path),
    )

    assert result.is_error is True
    assert '删除文本时请传 new_text: ""' in json.loads(result.output)["error"]


@pytest.mark.asyncio
async def test_file_tool_provider_write_accepts_file_tags(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tagged: list[tuple[str, list[str]]] = []
    monkeypatch.setattr(file_ops, "set_file_tags", lambda path, tags: tagged.append((path, tags)))
    provider = FileToolProvider(FakeFileSystem())

    result = await provider.call_tool(
        "Write",
        {"file_path": "written.txt", "content": "hello", "tags": ["报告", "初稿"]},
        context=_context(tmp_path),
    )

    assert result.is_error is False
    assert tagged == [("/tmp/written.txt", ["报告", "初稿"])]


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
async def test_file_tool_provider_returns_placeholder_for_images_with_text_model(
    tmp_path: Path,
) -> None:
    image_path = tmp_path / "photo.png"
    image_path.write_bytes(b"\x89PNG\r\n\x1a\nplaceholder")
    provider = FileToolProvider(FakeFileSystem())

    result = await provider.call_tool(
        "Read",
        {"file_path": "photo.png"},
        context=_context(
            tmp_path,
            multimodal_policy=MultimodalPolicy(
                model="text-model",
                supports_image_input=False,
            ),
        ),
    )

    assert result.is_error is False
    assert "已读取图片:" in result.output
    assert "当前模型不支持图片输入" in result.output
    assert "未向模型发送图片内容" in result.output
    assert result.extra_content is None


@pytest.mark.asyncio
async def test_file_tool_provider_validates_image_before_text_model_placeholder(
    tmp_path: Path,
) -> None:
    provider = FileToolProvider(FakeFileSystem())

    result = await provider.call_tool(
        "Read",
        {"file_path": "missing.png"},
        context=_context(
            tmp_path,
            multimodal_policy=MultimodalPolicy(
                model="text-model",
                supports_image_input=False,
            ),
        ),
    )

    assert result.is_error is True
    assert "已读取图片:" not in result.output
    assert "missing.png" in result.output


@pytest.mark.asyncio
async def test_file_tool_provider_removes_exported_temp_file_for_text_model_placeholder(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    (tmp_path / "photo.png").write_bytes(_ONE_BY_ONE_PNG)
    exported_path = tmp_path / "exported.png"

    class FakeNamedTemporaryFile:
        def __init__(self, *, delete: bool, suffix: str) -> None:
            self.name = str(exported_path.with_suffix(suffix))
            self._file = open(self.name, "wb")

        def __enter__(self):
            return self

        def __exit__(self, *args: object) -> None:
            self._file.close()

        def write(self, data: bytes) -> int:
            return self._file.write(data)

    monkeypatch.setattr(file_ops.tempfile, "NamedTemporaryFile", FakeNamedTemporaryFile)
    provider = FileToolProvider(RootedBytesFileSystem(tmp_path))

    result = await provider.call_tool(
        "Read",
        {"file_path": "photo.png"},
        context=_context(
            tmp_path,
            multimodal_policy=MultimodalPolicy(
                model="text-model",
                supports_image_input=False,
            ),
        ),
    )

    assert result.is_error is False
    assert "当前模型不支持图片输入" in result.output
    assert not exported_path.exists()


@pytest.mark.asyncio
async def test_file_tool_provider_returns_image_content_for_vision_model(tmp_path: Path) -> None:
    (tmp_path / "photo.png").write_bytes(_ONE_BY_ONE_PNG)
    provider = FileToolProvider(RootedBytesFileSystem(tmp_path))

    result = await provider.call_tool(
        "Read",
        {"file_path": "photo.png"},
        context=_context(
            tmp_path,
            multimodal_policy=MultimodalPolicy(
                model="vision-model",
                supports_image_input=True,
            ),
        ),
    )

    assert result.is_error is False
    assert result.output.startswith("已读取图片:")
    assert "photo.png" in result.output
    assert result.extra_content is not None
    assert result.extra_content[0]["type"] == "image_url"
    assert result.extra_content[0]["image_url"]["url"].startswith("data:image/png;base64,")


class _FixedBytesFileSystem(LocalPathFileSystem):
    """read_file_bytes 返回固定内容，用来把运行时字节与宿主同名文件区分开。"""

    def __init__(self, payload: bytes | None) -> None:
        super().__init__()
        self._payload = payload

    async def read_file_bytes(self, path: str) -> bytes:
        if self._payload is None:
            raise OSError("运行时读取失败")
        return self._payload


@pytest.mark.asyncio
async def test_file_tool_provider_image_uses_runtime_bytes_not_host_file(
    tmp_path: Path,
) -> None:
    """图片内容必须来自运行时；宿主上的同名文件不参与。"""
    (tmp_path / "photo.png").write_bytes(b"host-copy-not-a-png")
    provider = FileToolProvider(_FixedBytesFileSystem(_ONE_BY_ONE_PNG))

    result = await provider.call_tool(
        "Read",
        {"file_path": "photo.png"},
        context=_context(
            tmp_path,
            multimodal_policy=MultimodalPolicy(
                model="vision-model",
                supports_image_input=True,
            ),
        ),
    )

    assert result.is_error is False
    assert result.extra_content is not None
    assert result.extra_content[0]["image_url"]["url"].startswith(
        "data:image/png;base64,"
    )


@pytest.mark.asyncio
async def test_file_tool_provider_rejects_oversized_image_by_runtime_size(
    tmp_path: Path,
) -> None:
    oversized = b"\x89PNG\r\n\x1a\n" + b"0" * (file_ops._IMAGE_MAX_BYTES + 1)
    provider = FileToolProvider(_FixedBytesFileSystem(oversized))

    result = await provider.call_tool(
        "Read",
        {"file_path": "photo.png"},
        context=_context(
            tmp_path,
            multimodal_policy=MultimodalPolicy(
                model="vision-model",
                supports_image_input=True,
            ),
        ),
    )

    assert result.is_error is True
    assert "图片文件过大" in result.output


@pytest.mark.asyncio
async def test_file_tool_provider_reports_runtime_image_read_failure(
    tmp_path: Path,
) -> None:
    provider = FileToolProvider(_FixedBytesFileSystem(None))

    result = await provider.call_tool(
        "Read",
        {"file_path": "photo.png"},
        context=_context(
            tmp_path,
            multimodal_policy=MultimodalPolicy(
                model="vision-model",
                supports_image_input=True,
            ),
        ),
    )

    assert result.is_error is True
    assert "运行时读取失败" in result.output


@pytest.mark.asyncio
async def test_file_tool_provider_write_emits_artifact_created_except_plan_yaml(
    tmp_path: Path,
    sandbox_tag_backing,
) -> None:
    tag_requests = sandbox_tag_backing(_display_path(tmp_path))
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
        "path": _display_path(tmp_path, "written.txt"),
        "chars_written": 5,
        "workspace_changed": True,
    }
    assert [event.type for event in handler.events] == ["artifact:created"]
    assert handler.events[0].payload == {
        "file_path": _display_path(tmp_path, "written.txt"),
        "content_type": "text/plain",
        "title": "written.txt",
        "content": "hello",
    }
    assert "解析结果: 共识别 1 个步骤" in plan_result.output
    assert tag_requests == [
        (_display_path(tmp_path, "written.txt"), ["AI 生成"]),
        (_display_path(tmp_path, "PLAN.yaml"), ["AI 生成"]),
    ]


@pytest.mark.asyncio
async def test_project_write_emits_workspace_relative_artifact_path(tmp_path: Path) -> None:
    register_user_home_path(tmp_path)
    project_root = tmp_path / "projects" / "shift-scheduler"
    project_root.mkdir(parents=True)

    class HostPathFileSystem(FakeFileSystem):
        async def write_file(self, path: str, content: str) -> WriteResult:
            return WriteResult(
                chars_written=len(content),
                path=str(project_root / Path(path).name),
            )

    handler = CollectingHandler()
    context = replace(
        _context(tmp_path, handler),
        cwd="/root/projects/shift-scheduler",
        workspace_root=str(project_root),
    )

    result = await FileToolProvider(HostPathFileSystem()).call_tool(
        "Write",
        {"file_path": "report.txt", "content": "hello"},
        context=context,
    )

    assert handler.events[0].payload["file_path"] == "report.txt"
    # workspace:changed 事件带同一个相对路径，前端据此只刷新这个文件。
    assert result.metadata["changed_paths"] == ["report.txt"]


@pytest.mark.asyncio
async def test_windows_daemon_write_preserves_artifact_path() -> None:
    class WindowsDaemonFileSystem(FakeFileSystem):
        async def write_file(self, path: str, content: str) -> WriteResult:
            return WriteResult(chars_written=len(content), path=path)

    handler = CollectingHandler()
    provider = FileToolProvider(WindowsDaemonFileSystem())
    context = ToolCallContext(
        session_id="session-1",
        loop_name="root",
        cwd=r"C:\Users\alice\project",
        runtime_home=r"C:\Users\alice",
        path_namespace="native",
        event_handler=handler,
    )

    result = await provider.call_tool(
        "Write",
        {"file_path": r"reports\report.md", "content": "hello"},
        context=context,
    )

    assert result.is_error is False
    assert handler.events[0].payload == {
        "file_path": "reports/report.md",
        "content_type": "text/markdown",
        "title": "report.md",
        "content": "hello",
    }


@pytest.mark.asyncio
async def test_daemon_home_write_skips_host_tags_and_unopenable_artifact_event(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class DaemonFileSystem(FakeFileSystem):
        async def write_file(self, path: str, content: str) -> WriteResult:
            return WriteResult(chars_written=len(content), path=path)

    handler = CollectingHandler()
    provider = FileToolProvider(DaemonFileSystem())
    monkeypatch.setattr(
        file_ops,
        "set_file_tags",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(
            AssertionError("daemon write must not tag a server-side path")
        ),
    )
    context = ToolCallContext(
        session_id="session-1",
        loop_name="root",
        cwd=r"C:\Users\alice\project",
        runtime_home=r"C:\Users\alice",
        path_namespace="native",
        event_handler=handler,
    )

    result = await provider.call_tool(
        "Write",
        {"file_path": r"C:\Users\alice\report.pdf", "content": "pdf"},
        context=context,
    )

    assert result.is_error is False
    assert handler.events == []
    assert "文件面板管理范围之外" in result.output
    assert "可继续通过文件工具或 Bash 使用路径" in result.output


@pytest.mark.asyncio
async def test_container_only_write_skips_host_tags_and_artifact_event(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class ContainerOnlyFileSystem(FakeFileSystem):
        async def write_file(self, path: str, content: str) -> WriteResult:
            return WriteResult(
                chars_written=len(content),
                path=path,
                host_accessible=False,
            )

    handler = CollectingHandler()
    monkeypatch.setattr(
        file_ops,
        "set_file_tags",
        lambda *_args, **_kwargs: (_ for _ in ()).throw(
            AssertionError("container-only path must not be tagged on the host")
        ),
    )

    result = await FileToolProvider(ContainerOnlyFileSystem()).call_tool(
        "Write",
        {"file_path": "/tmp/report.md", "content": "report"},
        context=_context(tmp_path, handler),
    )

    assert result.is_error is False
    assert handler.events == []
    assert result.metadata is not None
    assert result.metadata["path"] == "/tmp/report.md"


@pytest.mark.parametrize(
    "file_path",
    ["PLAN.yaml", r"C:\Users\alice\project\PLAN.yaml"],
)
def test_windows_daemon_planning_accepts_root_plan(file_path: str) -> None:
    resolved, error = validate_planning_write_path(
        file_path,
        r"C:\Users\alice\project",
        runtime_home=r"C:\Users\alice",
        path_namespace="native",
    )

    assert error is None
    assert resolved is not None
    assert resolved.as_display() == r"C:\Users\alice\project\PLAN.yaml"


def test_planning_write_expands_session_path_variable(tmp_path: Path) -> None:
    register_user_home_path(tmp_path)
    project_root = tmp_path / "projects" / "shift-scheduler"
    project_root.mkdir(parents=True)
    resolved, error = validate_planning_write_path(
        "${PROJECT_DIR}/PLAN.yaml",
        str(project_root),
        path_env={"PROJECT_DIR": "/root/projects/shift-scheduler"},
    )

    assert error is None
    assert resolved is not None
    assert resolved.as_display() == "/root/projects/shift-scheduler/PLAN.yaml"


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
            _display_path(tmp_path, "PLAN.yaml"),
            "title: demo\nobjective: ship it\nsteps:\n- label: first step\n  id: '1'\n",
        )
    ]
    assert [call[2] for call in file_system.confined_write_calls] == [
        _display_path(tmp_path)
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
            "path": "PLAN.yaml",
            "edits": [{"old_text": "objective: ship it", "new_text": "objective: "}],
            "expected_checksum": "plan-sum-1",
        },
        context=_context(tmp_path, mode="planning"),
    )

    assert result.is_error is True
    assert "已回滚本次编辑" in json.loads(result.output)["error"]
    assert file_system.content == original
    assert file_system.write_calls == [
        (_display_path(tmp_path, "PLAN.yaml"), "title: demo\nobjective: \nsteps:\n  - label: first step\n"),
        (_display_path(tmp_path, "PLAN.yaml"), original),
    ]
    assert [call[2] for call in file_system.confined_write_calls] == [
        _display_path(tmp_path),
        _display_path(tmp_path),
    ]


@pytest.mark.asyncio
async def test_file_tool_provider_restricts_planning_edits_to_root_plan_yaml(
    tmp_path: Path,
) -> None:
    file_system = PlanEditFileSystem("notes")
    provider = FileToolProvider(file_system)

    result = await provider.call_tool(
        "Edit",
        {
            "path": "notes.txt",
            "edits": [{"old_text": "notes", "new_text": "changed"}],
        },
        context=_context(tmp_path, mode="planning"),
    )

    assert result.is_error is True
    assert json.loads(result.output)["error"].startswith("规划模式下只能写入")
    assert file_system.write_calls == []

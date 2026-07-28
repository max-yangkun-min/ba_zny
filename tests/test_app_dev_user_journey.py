from __future__ import annotations

import shlex
from pathlib import Path
from typing import Any

import pytest
import yaml

from blade_agent.core.runtime.loop import agent_loop
from blade_agent.core.runtime.types import LLMRequestConfig, ToolCallContext, ToolResult

from _core_loop_helpers import _EventRecorder, _FakeLLM, _ToolCaller, _tool_call


APP_DEV = Path("host/src/blade_agent/host/solutions/builtin/app-dev")


def _response(name: str, tool_call_id: str, **arguments: Any) -> dict[str, Any]:
    return {
        "role": "assistant",
        "content": "",
        "tool_calls": [_tool_call(name, arguments, tool_call_id)],
    }


def _read(skill_id: str) -> dict[str, Any]:
    path = (APP_DEV / "skills" / skill_id / "SKILL.md").resolve()
    return _response("Read", f"read-{skill_id}", file_path=str(path))


def _ask(tool_call_id: str, question: str, *labels: str) -> dict[str, Any]:
    return _response(
        "AskUserQuestion",
        tool_call_id,
        questions=[
            {
                "question": question,
                "options": [{"label": label} for label in labels],
            }
        ],
    )


def _ask_many(
    tool_call_id: str, questions: list[tuple[str, tuple[str, ...]]]
) -> dict[str, Any]:
    return _response(
        "AskUserQuestion",
        tool_call_id,
        questions=[
            {
                "question": question,
                "options": [{"label": label} for label in labels],
            }
            for question, labels in questions
        ],
    )


class JourneyHarness:
    def __init__(
        self,
        tmp_path: Path,
        initial_message: str,
        responses: list[dict[str, Any]],
    ) -> None:
        self.workspace = tmp_path / "workspace"
        self.workspace.mkdir()
        self.browser_skill = tmp_path / "browser-SKILL.md"
        self.browser_skill.write_text(
            "# Browser\n操作真实页面并断言业务结果。", encoding="utf-8"
        )
        self.history: list[dict[str, Any]] = [
            {"role": "user", "content": initial_message}
        ]
        self.llm = _FakeLLM(responses)
        self.recorder = _EventRecorder()
        self.tool_caller = _ToolCaller(self._call_tool)

    def _system_prompt(self) -> str:
        role = yaml.safe_load(
            (APP_DEV / "roles/default/role.yaml").read_text(encoding="utf-8")
        )
        skill_paths = [
            (APP_DEV / "skills" / skill_id / "SKILL.md").resolve()
            for skill_id in role["local_skills"]
        ]
        skill_paths.append(self.browser_skill)
        skills = "\n".join(
            f'<skill id="{path.parent.name}" path="{path}"/>' for path in skill_paths
        )
        return (APP_DEV / "roles/default/AGENTS.md.j2").read_text(
            encoding="utf-8"
        ) + f"\n<available_skills>\n{skills}\n</available_skills>"

    def _call_tool(self, name: str, arguments: dict[str, Any]) -> ToolResult:
        if name == "Read":
            path = Path(str(arguments["file_path"]))
            if not path.is_absolute():
                path = self.workspace / path
            return ToolResult(output=path.read_text(encoding="utf-8"))
        if name == "Write":
            path = self.workspace / str(arguments["file_path"])
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(str(arguments["content"]), encoding="utf-8")
            return ToolResult(output=f"已写入 {path.name}")
        if name == "Bash":
            command = shlex.split(str(arguments["command"]))
            if command[:2] == ["blade", "ui"]:
                assert "--html" in command or "--url" in command
                assert "--preview" in command or "--inline" in command
            if command[:3] == ["blade", "project", "create"]:
                assert len(command) == 4
                assert command[3].startswith("/root/")
        if name == "Browser" and arguments.get("scenario") == "invalid-before-fix":
            return ToolResult(output="失败：空书名仍然可以保存")
        return ToolResult(output="ok")

    async def run(self):
        return await agent_loop(
            llm=self.llm,
            llm_config=LLMRequestConfig(model="fake"),
            system_prompt=self._system_prompt(),
            history=self.history,
            call_tool=self.tool_caller,
            resolve_tool_name=lambda name: name,
            context=ToolCallContext(
                session_id="app-dev-session",
                loop_name="root",
                cwd=str(self.workspace),
                event_handler=self.recorder,
            ),
            pause_on_tools={"AskUserQuestion"},
            max_turns=30,
            event_handler=self.recorder,
            on_entry=lambda entry: self.history.append(dict(entry)),
        )

    def answer(self, result: Any, text: str) -> None:
        assert result.finish_reason == "paused"
        self.history.extend(
            [
                {
                    "role": "tool",
                    "tool_call_id": result.pause_tool["tool_call_id"],
                    "name": "AskUserQuestion",
                    "content": "用户已回答",
                },
                {"role": "user", "content": text},
            ]
        )

    @property
    def calls(self) -> list[tuple[str, dict[str, Any], ToolCallContext]]:
        return self.tool_caller.calls


def _index(
    calls: list[tuple[str, dict[str, Any], ToolCallContext]],
    name: str,
    key: str | None = None,
    text: str | None = None,
) -> int:
    for index, (call_name, arguments, _) in enumerate(calls):
        if call_name == name and (
            key is None or (text is not None and text in str(arguments.get(key, "")))
        ):
            return index
    raise AssertionError(f"未找到调用：{name} {key=} {text=}")


@pytest.mark.asyncio
async def test_new_app_reaches_scope_implementation_and_browser_retest(
    tmp_path: Path,
) -> None:
    harness = JourneyHarness(
        tmp_path,
        "帮我写一个图书管理系统",
        [
            _read("start-app"),
            _ask("start-choice", "你希望怎样开始？", "快速看效果", "先梳理需求"),
            _read("product-design"),
            _ask_many(
                "business-context",
                [
                    ("主要由谁使用？", ("图书管理员",)),
                    ("首版最重要的流程是什么？", ("登记、借出和归还",)),
                    ("没有库存时怎样处理？", ("阻止借出并提示",)),
                ],
            ),
            _ask("scope-confirmation", "按以上范围开发首版，可以吗？", "确认"),
            _response(
                "Write",
                "requirements",
                file_path="requirements.html",
                content="<h1>图书管理需求</h1>",
            ),
            _response(
                "Bash",
                "show-requirements",
                command="blade ui --html requirements.html --preview",
            ),
            _response(
                "Write",
                "formal-app",
                file_path="app.html",
                content="<input required><button>登记</button>",
            ),
            _response(
                "Bash", "show-app", command="blade ui --html app.html --preview"
            ),
            _read("functional-test"),
            lambda _messages: _response(
                "Read", "read-browser", file_path=str(harness.browser_skill)
            ),
            _response("Browser", "normal", scenario="borrow-and-return"),
            _response("Browser", "invalid", scenario="invalid-before-fix"),
            _response(
                "Write",
                "fix",
                file_path="app.html",
                content="<input required><p>书名不能为空</p>",
            ),
            _response("Browser", "retest", scenario="invalid-after-fix"),
            _response("Browser", "regression", scenario="normal-regression"),
            _ask("save", "应用已通过验收，要保存为长期项目吗？", "保存", "先不保存"),
            _read("project-management"),
            _response("Bash", "prepare-project-parent", command="mkdir -p /root/projects"),
            _response(
                "Bash",
                "save-project",
                command="blade project create /root/projects/library-management",
            ),
            {"role": "assistant", "content": "图书管理应用已保存。"},
        ],
    )

    start = await harness.run()
    question = start.pause_tool["arguments"]["questions"][0]
    assert [option["label"] for option in question["options"]] == [
        "快速看效果",
        "先梳理需求",
    ]
    assert not any(
        word in str(question) for word in ("Git", "Project", "看板", "Agent", "端口")
    )
    harness.answer(start, "先梳理需求")

    business = await harness.run()
    assert len(business.pause_tool["arguments"]["questions"]) == 3
    assert not any(
        name in {"Write", "Bash", "Project", "Task"} for name, _, _ in harness.calls
    )
    harness.answer(business, "管理员使用，首版做借还书")

    confirmation = await harness.run()
    assert not any(
        name in {"Write", "Bash", "Project", "Task"} for name, _, _ in harness.calls
    )
    harness.answer(confirmation, "确认")

    save = await harness.run()
    assert save.pause_tool["arguments"]["questions"][0]["question"].startswith(
        "应用已通过验收"
    )
    harness.answer(save, "保存")
    completed = await harness.run()
    assert completed.output == "图书管理应用已保存。"

    calls = harness.calls
    requirements = _index(calls, "Write", "file_path", "requirements.html")
    show_requirements = _index(
        calls, "Bash", "command", "blade ui --html requirements.html --preview"
    )
    app = _index(calls, "Write", "file_path", "app.html")
    show_app = _index(calls, "Bash", "command", "blade ui --html app.html --preview")
    functional = _index(calls, "Read", "file_path", "/functional-test/")
    browser = _index(calls, "Read", "file_path", "browser-SKILL.md")
    failed = _index(calls, "Browser", "scenario", "invalid-before-fix")
    fixed = _index(calls, "Browser", "scenario", "invalid-after-fix")
    regression = _index(calls, "Browser", "scenario", "regression")
    project_management = _index(
        calls, "Read", "file_path", "/project-management/"
    )
    prepare_project_parent = _index(calls, "Bash", "command", "mkdir -p /root/projects")
    save_project = _index(calls, "Bash", "command", "blade project create")
    assert requirements < show_requirements < app < show_app < functional
    assert functional < browser < failed < fixed
    assert fixed < regression
    assert regression < project_management < prepare_project_parent < save_project
    assert (
        calls[save_project][1]["command"]
        == "blade project create /root/projects/library-management"
    )
    assert any(
        name == "Write" and failed < index < fixed
        for index, (name, _, _) in enumerate(calls)
    )
    assert "书名不能为空" in (harness.workspace / "app.html").read_text(
        encoding="utf-8"
    )


@pytest.mark.asyncio
async def test_explicit_quick_feedback_skips_start_choice(tmp_path: Path) -> None:
    harness = JourneyHarness(
        tmp_path,
        "快速做个客户跟进工具，先让我看看",
        [
            _read("start-app"),
            _response("Bash", "template", command="blade hub template list"),
            _response(
                "Write",
                "prototype",
                file_path="prototype.html",
                content="<button>新增跟进</button>",
            ),
            _response(
                "Bash", "show", command="blade ui --html prototype.html --preview"
            ),
            _ask("direction", "这个业务方向符合预期吗？", "符合"),
            _response(
                "Write",
                "app",
                file_path="app.html",
                content="<button>新增跟进</button><p>已保存</p>",
            ),
            _response(
                "Bash", "show-app", command="blade ui --html app.html --preview"
            ),
            _read("functional-test"),
            lambda _messages: _response(
                "Read", "browser", file_path=str(harness.browser_skill)
            ),
            _response("Browser", "normal", scenario="create-follow-up"),
            {"role": "assistant", "content": "正式应用已完成浏览器验收。"},
        ],
    )

    direction = await harness.run()
    assert (
        "怎样开始" not in direction.pause_tool["arguments"]["questions"][0]["question"]
    )
    assert (
        sum(
            "template list" in str(arguments.get("command"))
            for name, arguments, _ in harness.calls
            if name == "Bash"
        )
        == 1
    )
    harness.answer(direction, "符合")
    completed = await harness.run()
    assert completed.output == "正式应用已完成浏览器验收。"
    assert _index(harness.calls, "Write", "file_path", "app.html") < _index(
        harness.calls, "Browser"
    )


@pytest.mark.asyncio
async def test_existing_app_uses_direct_change_and_regression(tmp_path: Path) -> None:
    harness = JourneyHarness(
        tmp_path,
        "把借阅列表加一个逾期筛选",
        [
            _response("Read", "read-app", file_path="app.html"),
            _response(
                "Write",
                "change",
                file_path="app.html",
                content="<button>逾期筛选</button>",
            ),
            _response(
                "Bash", "show-change", command="blade ui --html app.html --preview"
            ),
            _read("functional-test"),
            lambda _messages: _response(
                "Read", "browser", file_path=str(harness.browser_skill)
            ),
            _response("Browser", "regression", scenario="overdue-filter"),
            {"role": "assistant", "content": "逾期筛选已完成并通过回归。"},
        ],
    )
    (harness.workspace / "app.html").write_text("<div>借阅列表</div>", encoding="utf-8")

    completed = await harness.run()
    assert completed.output == "逾期筛选已完成并通过回归。"
    read_paths = [
        str(arguments["file_path"])
        for name, arguments, _ in harness.calls
        if name == "Read"
    ]
    assert not any(path.endswith("/start-app/SKILL.md") for path in read_paths)
    assert all(name != "AskUserQuestion" for name, _, _ in harness.calls)
    assert (
        _index(harness.calls, "Write")
        < _index(harness.calls, "Read", "file_path", "/functional-test/")
        < _index(harness.calls, "Browser")
    )

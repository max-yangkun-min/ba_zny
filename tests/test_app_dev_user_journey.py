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


def _read_reference(skill_id: str, filename: str) -> dict[str, Any]:
    path = (APP_DEV / "skills" / skill_id / "references" / filename).resolve()
    return _response(
        "Read",
        f"read-{skill_id}-{Path(filename).stem}",
        file_path=str(path),
    )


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
        value = str(arguments.get(key, "")).replace("\\", "/") if key else ""
        if call_name == name and (
            key is None or (text is not None and text in value)
        ):
            return index
    raise AssertionError(f"未找到调用：{name} {key=} {text=}")


@pytest.mark.asyncio
async def test_new_app_reaches_scope_implementation_and_browser_retest(
    tmp_path: Path,
) -> None:
    initial_requirements = """# 图书管理需求文档

状态：草案
一句话摘要：帮助待确认的业务角色管理图书借阅。

## 目标与成功信号
- 已知：用户希望制作图书管理系统。
- 待决定：主要使用者、首版核心流程、无库存处理方式。

## 核心业务流程
待本轮讨论后补充。

## 最近变更
- 根据用户原始目标建立第一版需求草案。
"""
    scoped_requirements = """# 图书管理需求文档

状态：待确认

## 首版范围
- 必做：登记、借出、归还。
- 明确不做：跨馆调拨。

## 用户故事
US-01｜作为图书管理员，我想登记新书，以便馆藏记录保持准确。
US-02｜作为图书管理员，我想借出和归还图书，以便库存状态保持准确。

## 验收标准与追踪
AC-01-01｜当管理员填写有效书名时，那么系统应保存新书并在列表显示。
AC-02-01｜当馆藏可借时，如果管理员办理借出，那么系统应显示已借出。
AC-02-02｜当馆藏为零时，如果管理员尝试借出，那么系统应阻止并给出提示。

## 开工准入检查
- [x] 首版必做故事均有可观察验收标准

## 验收准出要求
- 全部首版必做故事通过，核心正常路径和关键异常路径有真实页面证据。
"""
    initial_visual = """<!doctype html>
<html><head><style>
body{font:18px sans-serif;color:#172033;background:#f4f7fb}
main{max-width:1280px;margin:auto;padding:40px}
.status{color:#8a4b08}.card{background:white;padding:24px;margin:16px 0}
</style></head><body><main>
<p class="status">需求草案</p><h1>图书管理系统</h1>
<section class="card"><h2>当前理解</h2><p>先确认使用者与核心流程。</p></section>
<svg viewBox="0 0 600 120" role="img" aria-label="需求讨论流程">
<rect x="10" y="25" width="160" height="60" fill="#dbeafe"/>
<rect x="220" y="25" width="160" height="60" fill="#dcfce7"/>
<rect x="430" y="25" width="160" height="60" fill="#fef3c7"/>
<text x="45" y="60">理解目标</text><text x="255" y="60">确认范围</text>
<text x="465" y="60">定义验收</text></svg>
</main></body></html>"""
    scoped_visual = """<!doctype html>
<html><head><style>
body{font:18px sans-serif;color:#172033;background:#f4f7fb}
main{max-width:1280px;margin:auto;padding:40px}.card{background:white;padding:24px}
</style></head><body><main>
<p>需求草案 · 待确认</p><h1>图书管理系统</h1>
<svg viewBox="0 0 760 120" role="img" aria-label="借阅业务流程">
<text x="10" y="60">登记 → 借出 → 归还 → 库存恢复</text></svg>
<section class="card"><h2>用户故事</h2><p>US-01 登记新书</p><p>US-02 借出与归还</p>
<h2>验收标准</h2><p>AC-02-02 无库存时阻止借出并提示</p>
<h2>验收准出</h2><p>全部必做故事取得真实页面证据后才可准出。</p></section>
</main></body></html>"""
    confirmed_requirements = scoped_requirements.replace(
        "状态：待确认", "状态：已确认"
    )
    confirmed_visual = scoped_visual.replace("需求草案 · 待确认", "已确认需求")
    acceptance_report = """# 图书管理应用验收报告

整体结论：准出

| 故事 | 验收标准 | 结果 | 业务证据 |
| --- | --- | --- | --- |
| US-01 | AC-01-01 | 通过 | 登记后列表显示新书 |
| US-02 | AC-02-01 | 通过 | 借出和归还后库存状态正确变化 |
| US-02 | AC-02-02 | 通过 | 无库存时页面阻止借出并显示提示 |

核心正常路径与关键异常路径均已通过修复后回归。
"""
    harness = JourneyHarness(
        tmp_path,
        "帮我写一个图书管理系统",
        [
            _read("start-app"),
            _read("project-management"),
            _response("Bash", "prepare-project-parent", command="mkdir -p /root/projects"),
            _response(
                "Bash",
                "save-project",
                command=(
                    'blade project create /root/projects/library-management '
                    '--name "图书管理"'
                ),
            ),
            _ask("start-choice", "你希望怎样开始？", "快速看效果", "先梳理需求"),
            _read("product-design"),
            _read_reference("product-design", "visual-requirements.md"),
            _response(
                "Write",
                "initial-requirements",
                file_path="docs/需求文档.md",
                content=initial_requirements,
            ),
            _response(
                "Write",
                "initial-requirements-visual",
                file_path="docs/需求文档.html",
                content=initial_visual,
            ),
            _response(
                "Bash",
                "show-initial-requirements",
                command="blade ui --html docs/需求文档.html --preview",
            ),
            _ask_many(
                "business-context",
                [
                    ("主要由谁使用？", ("图书管理员",)),
                    ("首版最重要的流程是什么？", ("登记、借出和归还",)),
                    ("没有库存时怎样处理？", ("阻止借出并提示",)),
                ],
            ),
            _response(
                "Write",
                "scoped-requirements",
                file_path="docs/需求文档.md",
                content=scoped_requirements,
            ),
            _response(
                "Write",
                "scoped-requirements-visual",
                file_path="docs/需求文档.html",
                content=scoped_visual,
            ),
            _response(
                "Bash",
                "show-scoped-requirements",
                command="blade ui --html docs/需求文档.html --preview",
            ),
            _ask("scope-confirmation", "按以上范围开发首版，可以吗？", "确认"),
            _response(
                "Write",
                "confirm-requirements",
                file_path="docs/需求文档.md",
                content=confirmed_requirements,
            ),
            _response(
                "Write",
                "confirm-requirements-visual",
                file_path="docs/需求文档.html",
                content=confirmed_visual,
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
            _response(
                "Write",
                "acceptance-report",
                file_path="docs/验收报告.md",
                content=acceptance_report,
            ),
            {"role": "assistant", "content": "图书管理应用已完成并通过验收。"},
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
    writes_before_business = [
        str(arguments["file_path"])
        for name, arguments, _ in harness.calls
        if name == "Write"
    ]
    assert writes_before_business == ["docs/需求文档.md", "docs/需求文档.html"]
    assert not any(
        name in {"Project", "Task", "Browser"} for name, _, _ in harness.calls
    )
    assert all(
        "docs/需求文档.html" in str(arguments.get("command", ""))
        for name, arguments, _ in harness.calls
        if name == "Bash" and "blade ui" in str(arguments.get("command", ""))
    )
    assert "待决定" in (harness.workspace / "docs/需求文档.md").read_text(
        encoding="utf-8"
    )
    assert "<svg" in (harness.workspace / "docs/需求文档.html").read_text(
        encoding="utf-8"
    )
    harness.answer(business, "管理员使用，首版做借还书")

    confirmation = await harness.run()
    requirements_before_confirmation = (
        harness.workspace / "docs/需求文档.md"
    ).read_text(encoding="utf-8")
    assert "US-01" in requirements_before_confirmation
    assert "AC-02-02" in requirements_before_confirmation
    assert "开工准入检查" in requirements_before_confirmation
    assert "验收准出要求" in requirements_before_confirmation
    assert not any(
        name in {"Project", "Task", "Browser"} for name, _, _ in harness.calls
    )
    assert not (harness.workspace / "app.html").exists()
    harness.answer(confirmation, "确认")

    completed = await harness.run()
    assert completed.output == "图书管理应用已完成并通过验收。"

    calls = harness.calls
    product_design = _index(calls, "Read", "file_path", "/product-design/SKILL.md")
    visual_reference = _index(
        calls, "Read", "file_path", "/product-design/references/visual-requirements.md"
    )
    initial_requirements_write = _index(
        calls, "Write", "content", "根据用户原始目标建立第一版需求草案"
    )
    initial_requirements_visual = _index(
        calls, "Write", "content", "需求讨论流程"
    )
    show_initial_requirements = _index(
        calls, "Bash", "command", "blade ui --html docs/需求文档.html --preview"
    )
    scoped_requirements_write = _index(calls, "Write", "content", "AC-02-02")
    scope_confirmation = _index(
        calls, "AskUserQuestion", "questions", "按以上范围开发首版"
    )
    confirmed_requirements_write = _index(
        calls, "Write", "content", "状态：已确认"
    )
    app = _index(calls, "Write", "file_path", "app.html")
    show_app = _index(calls, "Bash", "command", "blade ui --html app.html --preview")
    functional = _index(calls, "Read", "file_path", "/functional-test/")
    browser = _index(calls, "Read", "file_path", "browser-SKILL.md")
    failed = _index(calls, "Browser", "scenario", "invalid-before-fix")
    fixed = _index(calls, "Browser", "scenario", "invalid-after-fix")
    regression = _index(calls, "Browser", "scenario", "regression")
    acceptance = _index(calls, "Write", "file_path", "docs/验收报告.md")
    project_management = _index(
        calls, "Read", "file_path", "/project-management/"
    )
    prepare_project_parent = _index(calls, "Bash", "command", "mkdir -p /root/projects")
    save_project = _index(calls, "Bash", "command", "blade project create")
    assert project_management < prepare_project_parent < save_project < product_design
    assert product_design < visual_reference < initial_requirements_write
    assert initial_requirements_write < initial_requirements_visual
    assert initial_requirements_visual < show_initial_requirements
    assert show_initial_requirements < scoped_requirements_write < scope_confirmation
    assert scope_confirmation < confirmed_requirements_write < app
    assert app < show_app < functional
    assert functional < browser < failed < fixed
    assert fixed < regression < acceptance
    assert (
        calls[save_project][1]["command"]
        == 'blade project create /root/projects/library-management --name "图书管理"'
    )
    assert not any(
        name == "AskUserQuestion" and "保存" in str(arguments)
        for name, arguments, _ in calls
    )
    assert any(
        name == "Write" and failed < index < fixed
        for index, (name, _, _) in enumerate(calls)
    )
    assert "书名不能为空" in (harness.workspace / "app.html").read_text(
        encoding="utf-8"
    )
    assert "状态：已确认" in (harness.workspace / "docs/需求文档.md").read_text(
        encoding="utf-8"
    )
    report = (harness.workspace / "docs/验收报告.md").read_text(encoding="utf-8")
    assert "整体结论：准出" in report
    assert all(item in report for item in ("US-01", "AC-01-01", "US-02", "AC-02-02"))


@pytest.mark.asyncio
async def test_quick_feedback_choice_uses_pocketbase(tmp_path: Path) -> None:
    harness = JourneyHarness(
        tmp_path,
        "帮我做一个客户跟进工具",
        [
            _read("start-app"),
            _read("project-management"),
            _response("Bash", "prepare-project-parent", command="mkdir -p /root/projects"),
            _response(
                "Bash",
                "save-project",
                command=(
                    'blade project create /root/projects/customer-follow-up '
                    '--name "客户跟进"'
                ),
            ),
            _ask("start-choice", "你希望怎样开始？", "快速看效果", "先梳理需求"),
            _read("pocketbase"),
            _response(
                "Bash", "start-pocketbase", command="blade pocketbase start"
            ),
            _response(
                "Write", "app", file_path="src/App.tsx",
                content='pb.collection("follow_ups").create({ customer: "客户" })',
            ),
            _response(
                "Bash", "show-app",
                command="blade ui --url http://app.test:5173 --preview",
            ),
            _ask("direction", "这个业务方向符合预期吗？", "符合"),
            _read("functional-test"),
            lambda _messages: _response(
                "Read", "browser", file_path=str(harness.browser_skill)
            ),
            _response("Browser", "normal", scenario="create-follow-up"),
            _response("Browser", "persistence", scenario="refresh-follow-up"),
            {"role": "assistant", "content": "正式应用已完成浏览器验收。"},
        ],
    )

    choice = await harness.run()
    harness.answer(choice, "快速看效果")
    direction = await harness.run()
    harness.answer(direction, "符合")
    completed = await harness.run()
    assert completed.output == "正式应用已完成浏览器验收。"

    calls = harness.calls
    start_choice = _index(calls, "AskUserQuestion")
    save_project = _index(calls, "Bash", "command", "blade project create")
    direction_choice = _index(
        calls, "AskUserQuestion", "questions", "这个业务方向符合预期吗？"
    )
    show_app = _index(calls, "Bash", "command", "blade ui --url")
    functional_test = _index(calls, "Read", "file_path", "/functional-test/")
    assert save_project < start_choice < _index(
        calls, "Read", "file_path", "/pocketbase/SKILL.md"
    )
    assert _index(calls, "Read", "file_path", "/pocketbase/SKILL.md") < _index(
        calls, "Bash", "command", "blade pocketbase start"
    )
    assert _index(calls, "Bash", "command", "blade pocketbase start") < _index(
        calls, "Write", "file_path", "src/App.tsx"
    )
    assert _index(calls, "Write", "file_path", "src/App.tsx") < _index(
        calls, "Browser", "scenario", "refresh-follow-up"
    )
    assert show_app < direction_choice < functional_test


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

from __future__ import annotations

import json
from pathlib import Path

import pytest

from blade_agent.core.runtime.types import ToolCallContext, ToolResult, ToolSpec
from blade_agent.host.skills import SkillRegistry
from blade_agent.host.tool_host import (
    BuiltinToolProvider,
    ForkRequest,
    ForkToolProvider,
    MutableLoopToolRegistry,
    SkillToolProvider,
    ToolRegistry,
)

from ._tool_providers_helpers import (
    CollectingHandler,
    FakeSkillRunner,
    _context,
    _write_skill,
)


@pytest.mark.asyncio
async def test_skill_tool_provider_lists_and_runs_skill_tools(tmp_path: Path) -> None:
    builtin_dir = tmp_path / "skills"
    _write_skill(builtin_dir, "demo", "demo")
    registry = SkillRegistry(builtin_dir, registry_url="")
    runner = FakeSkillRunner()
    provider = SkillToolProvider(registry, runner)
    run_skill_spec = next(
        tool for tool in provider.list_tools() if tool.name == "RunSkillTool"
    )
    load_skill_spec = next(
        tool for tool in provider.list_tools() if tool.name == "LoadSkillTools"
    )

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
        {
            "skill_id": "demo",
            "tool_name": "demo_tool",
            "display_name": "演示工具",
            "args": {"city": "shanghai"},
        },
        context=_context(tmp_path),
    )

    assert run_skill_spec.parameters["required"] == ["skill_id", "tool_name"]
    assert "additionalProperties" not in run_skill_spec.parameters
    assert set(run_skill_spec.parameters["properties"]) == {
        "skill_id",
        "tool_name",
        "display_name",
        "args",
    }
    assert load_skill_spec.description == (
        "将指定 skill 中的工具动态加载为可直接调用的 function，"
        "加载后无需再通过 RunSkillTool 包装，可在下一轮直接调用。"
    )
    assert load_skill_spec.parameters == {
        "type": "object",
        "properties": {
            "skill_id": {"type": "string"},
            "tool_names": {
                "type": "array",
                "items": {"type": "string"},
                "description": "要加载的工具名列表；不传或传空则加载该 skill 的全部工具",
            },
        },
        "required": ["skill_id"],
    }
    tool_registry = ToolRegistry()
    tool_registry.register(provider)
    load_skill_schema = next(
        item["function"]
        for item in tool_registry.to_llm_schema()
        if item["function"]["name"] == "LoadSkillTools"
    )
    assert load_skill_schema == {
        "name": "LoadSkillTools",
        "description": load_skill_spec.description,
        "parameters": load_skill_spec.parameters,
    }
    first_result = json.loads(search_result.output)["results"][0]
    assert first_result["skill_id"] == "demo"
    assert first_result["description"] == "演示技能"
    assert json.loads(content_result.output)["skill_id"] == "demo"
    list_payload = json.loads(list_result.output)
    assert list_payload["tools"][0]["display_name"] == "演示工具"
    assert set(list_payload["tools"][0]) == {"name", "display_name", "description"}
    assert "run_example" not in list_payload
    assert "run_example" not in list_payload["tools"][0]
    assert list_payload["hint"] == "请调用 LoadSkillTools 将需要的工具加载后直接调用"
    assert "instruction" not in list_payload
    assert "args_schema" not in list_payload["tools"][0]
    assert "parameters" not in list_payload["tools"][0]
    assert json.loads(run_result.output)["result"] == {"value": 3}
    assert run_result.metadata == {
        "workspace_changed": True,
        "skill_origin": {
            "skill_id": "demo",
            "tool_name": "demo_tool",
            "invocation_mode": "legacy_run_skill_tool",
        },
    }
    assert runner.calls[0][1] == "demo_tool"
    assert runner.calls[0][2] == {"city": "shanghai"}
    assert runner.calls[0][3]["session_dir"] == str(tmp_path)
    assert runner.calls[0][3]["_sandbox_type"] == "default"


@pytest.mark.asyncio
async def test_skill_tool_provider_loads_dynamic_tools_into_loop_registry(tmp_path: Path) -> None:
    builtin_dir = tmp_path / "skills"
    _write_skill(builtin_dir, "demo", "demo")
    registry = SkillRegistry(builtin_dir, registry_url="")
    runner = FakeSkillRunner()
    provider = SkillToolProvider(registry, runner)
    loop_registry = MutableLoopToolRegistry(ToolRegistry())
    ctx = ToolCallContext(
        session_id="s1",
        loop_name="root",
        cwd=str(tmp_path),
        event_handler=None,
        mode="executing",
        tool_registry=loop_registry,
    )

    load_result = await provider.call_tool(
        "LoadSkillTools",
        {"skill_id": "demo", "tool_names": ["demo_tool"]},
        context=ctx,
    )

    payload = json.loads(load_result.output)
    assert payload["loaded_tools"][0]["name"] == "demo_tool"
    assert "下一轮可直接调用" in payload["instruction"]
    tool_schema = next(
        item["function"]
        for item in loop_registry.to_llm_schema()
        if item["function"]["name"] == "demo_tool"
    )
    meta_display_name_schema = tool_schema["parameters"]["properties"]["_meta_display_name"]
    assert meta_display_name_schema["type"] == "string"
    assert "pattern" not in meta_display_name_schema
    assert meta_display_name_schema["maxLength"] == 60
    assert "_meta_display_name" in tool_schema["parameters"]["required"]
    runtime_name = loop_registry.resolve_from_llm("demo_tool")
    assert runtime_name == "skill_dynamic:demo:demo_tool"

    dynamic_result = await loop_registry.call_tool(
        runtime_name,
        {"city": "shanghai", "_meta_display_name": "查询城市天气"},
        context=ctx,
    )

    assert dynamic_result.is_error is False
    assert json.loads(dynamic_result.output) == {"value": 3}
    assert dynamic_result.metadata == {
        "workspace_changed": True,
        "skill_origin": {
            "skill_id": "demo",
            "tool_name": "demo_tool",
            "invocation_mode": "dynamic_tool",
        },
    }
    assert runner.calls[0][1] == "demo_tool"
    assert runner.calls[0][2] == {"city": "shanghai"}

    dynamic_result = await loop_registry.call_tool(
        runtime_name,
        {"city": "beijing", "_meta_display_name": "创建方案2仿真实例"},
        context=ctx,
    )

    assert dynamic_result.is_error is False
    assert runner.calls[1][2] == {"city": "beijing"}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "arguments",
    [
        {"city": "shanghai"},
        {"city": "shanghai", "_meta_display_name": ""},
        {"city": "shanghai", "_meta_display_name": "   "},
        {"city": "shanghai", "_meta_display_name": None},
    ],
)
async def test_dynamic_skill_tool_requires_non_empty_meta_display_name(
    tmp_path: Path,
    arguments: dict[str, object],
) -> None:
    builtin_dir = tmp_path / "skills"
    _write_skill(builtin_dir, "demo", "demo")
    registry = SkillRegistry(builtin_dir, registry_url="")
    runner = FakeSkillRunner()
    provider = SkillToolProvider(registry, runner)
    loop_registry = MutableLoopToolRegistry(ToolRegistry())
    ctx = ToolCallContext(
        session_id="s1",
        loop_name="root",
        cwd=str(tmp_path),
        event_handler=None,
        mode="executing",
        tool_registry=loop_registry,
    )
    await provider.call_tool(
        "LoadSkillTools",
        {"skill_id": "demo", "tool_names": ["demo_tool"]},
        context=ctx,
    )
    runtime_name = loop_registry.resolve_from_llm("demo_tool")
    assert runtime_name == "skill_dynamic:demo:demo_tool"

    result = await loop_registry.call_tool(runtime_name, arguments, context=ctx)

    assert result.is_error is True
    payload = json.loads(result.output)
    assert "_meta_display_name" in payload["error"]
    assert runner.calls == []


@pytest.mark.asyncio
async def test_list_skill_tools_returns_one_sentence_description(tmp_path: Path) -> None:
    skills_dir = tmp_path / "skills"
    skill_dir = skills_dir / "demo"
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        "---\nname: demo\ndescription: 演示技能\n---\nbody\n",
        encoding="utf-8",
    )
    (skill_dir / "tools.py").write_text(
        """
from langchain_core.tools import tool


@tool("demo_tool")
def demo_tool(city: str) -> dict:
    \"\"\"生成城市报告。

    Args:
        city: 城市名称。

    Returns:
        报告内容。
    \"\"\"
    return {"city": city}
""".strip()
        + "\n",
        encoding="utf-8",
    )
    provider = SkillToolProvider(
        SkillRegistry(skills_dir, registry_url=""),
        FakeSkillRunner(),
    )

    result = await provider.call_tool(
        "ListSkillTools",
        {"skill_id": "demo"},
        context=_context(tmp_path),
    )

    payload = json.loads(result.output)
    assert payload["tools"][0] == {
        "name": "demo_tool",
        "display_name": "demo_tool",
        "description": "生成城市报告。",
    }


@pytest.mark.asyncio
async def test_skill_tool_provider_resolves_session_skill_from_subdir(tmp_path: Path) -> None:
    session_skill_dir = tmp_path / ".agents" / "skills" / "session-demo"
    _write_skill(tmp_path / ".agents" / "skills", "session-demo", "session-demo")
    runner = FakeSkillRunner()
    provider = SkillToolProvider(SkillRegistry(tmp_path / "skills", registry_url=""), runner)

    subdir = tmp_path / "work" / "nested"
    subdir.mkdir(parents=True, exist_ok=True)

    result = await provider.call_tool(
        "RunSkillTool",
        {
            "skill_id": "session-demo",
            "tool_name": "demo_tool",
            "args": {"city": "shanghai"},
        },
        context=_context(subdir),
    )

    assert result.is_error is False
    assert runner.calls[0][0] == session_skill_dir
    assert runner.calls[0][2] == {"city": "shanghai"}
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
    ]
    assert json.loads(ask_result.output)["questions"][0]["question"] == "继续吗？"
    assert handler.events == []
    assert json.loads(exit_result.output)["plan"] == "title: demo\n"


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


def test_fork_tool_description_schema_requires_chinese() -> None:
    async def spawn(request: ForkRequest) -> ToolResult:
        return ToolResult(output="child done")

    provider = ForkToolProvider(spawn)
    spec = provider.list_tools()[0]

    description_schema = spec.parameters["properties"]["description"]["description"]
    assert "必须使用中文" in description_schema
    assert "严禁直接使用英文短语" in description_schema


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

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.core.runtime.types import ToolResult
from blade_agent.host.self_test import run_engine_self_test


class _FakeLLM:
    default_model = "fake-model"

    def __init__(self, response: dict[str, Any] | Exception | list[dict[str, Any] | Exception]) -> None:
        self.responses = response if isinstance(response, list) else [response]
        self.calls: list[tuple[tuple[Any, ...], dict[str, Any]]] = []

    async def complete(self, *args: Any, **kwargs: Any) -> dict[str, Any]:
        self.calls.append((args, kwargs))
        response = self.responses.pop(0) if len(self.responses) > 1 else self.responses[0]
        if isinstance(response, Exception):
            raise response
        return response

    def prepare_history(self, messages: list[dict[str, Any]], **kwargs: Any) -> list[dict[str, Any]]:
        del kwargs
        return messages


class _FakeRegistry:
    def __init__(self, *, has_skill: bool = True, remote_configured: bool = True) -> None:
        self._registry_url = "https://skills.example"
        self.has_skill = has_skill
        self.remote_configured = remote_configured

    def has(self, skill_id: str) -> bool:
        del skill_id
        return self.has_skill

    def get(self, skill_id: str) -> SimpleNamespace:
        source_dir = (
            Path("core/builtin_skills/builtin/system_smoke_test_registry")
            if skill_id == "builtin/系统冒烟测试-已连接技能商店"
            else Path("core/builtin_skills/builtin/system_smoke_test_local")
        )
        return SimpleNamespace(source_dir=source_dir)


class _FakeSessionManager:
    def __init__(self, root: Path) -> None:
        self.root = root

    def sandbox_workspace_for_session(self, session_id: str) -> Path:
        return self.root / session_id / "workspace"


class _FakeRuntime:
    def __init__(self, result: ToolResult) -> None:
        self.result = result
        self.calls: list[tuple[tuple[Any, ...], dict[str, Any]]] = []

    async def run_skill_tool(self, *args: Any, **kwargs: Any) -> ToolResult:
        self.calls.append((args, kwargs))
        return self.result


class _FakeResponse:
    status_code = 200

    def raise_for_status(self) -> None:
        return None


class _FakeAsyncClient:
    def __init__(self, *args: Any, **kwargs: Any) -> None:
        del args, kwargs

    async def __aenter__(self) -> _FakeAsyncClient:
        return self

    async def __aexit__(self, *args: Any) -> None:
        del args

    async def get(self, *args: Any, **kwargs: Any) -> _FakeResponse:
        del args, kwargs
        return _FakeResponse()


def _smoke_prompt(registry_detail: str) -> str:
    return (
        "现在正在进行系统的自检，上一步的自检结果如下。"
        "请根据自检结果决定是使用未连接技能商店的系统冒烟测试，"
        "还是已连接技能商店的系统冒烟测试。然后返回机器可读的测试结果。\n\n"
        f"{registry_detail}"
    )


def _registry_smoke_final_response() -> str:
    return (
        "内置系统自检完成：registry 模式 4 项检查全部通过。\n"
        "检查项：\n"
        "1. tool_import：通过 - 自检工具模块已成功加载并开始执行。\n"
        "2. prompt_received：通过 - 已收到 Skill Registry 连通结果。\n"
        "3. html_card_payload_schema：通过 - 已构造 HTML 卡片 payload。\n"
        "4. url_card_payload_schema：通过 - 已构造 URL 预览 payload。"
    )


def _passing_llm_responses() -> list[dict[str, Any]]:
    return [{"content": "OK"}, {"content": _registry_smoke_final_response()}]


def _engine(
    tmp_path: Path,
    *,
    llm_response: dict[str, Any] | Exception | list[dict[str, Any] | Exception],
) -> SimpleNamespace:
    return SimpleNamespace(
        _profile=SimpleNamespace(model="fake-model", context_window=0),
        _llm=_FakeLLM(llm_response),
        skill_registry=_FakeRegistry(),
        session_manager=_FakeSessionManager(tmp_path),
        _execution_runtime=_FakeRuntime(
            ToolResult(
                output=json.dumps(
                    {
                        "status": "healthy",
                        "detail": (
                            "输入 prompt：remote_configured=true, remote_connected=true, status=200\n"
                            "工具检查结果：\n"
                            "内置系统自检完成：registry 模式 4 项检查全部通过。\n"
                            "检查项：\n"
                            "1. tool_import：通过 - 自检工具模块已成功加载并开始执行。\n"
                            "2. prompt_received：通过 - 已收到 Skill Registry 连通结果。\n"
                            "3. html_card_payload_schema：通过 - 已构造 HTML 卡片 payload。\n"
                            "4. url_card_payload_schema：通过 - 已构造 URL 预览 payload。"
                        ),
                        "checks": [
                            {"name": "tool_import", "status": "healthy"},
                            {"name": "prompt_received", "status": "healthy"},
                            {"name": "html_card_payload_schema", "status": "healthy"},
                            {"name": "url_card_payload_schema", "status": "healthy"},
                        ],
                    },
                    ensure_ascii=False,
                )
            )
        ),
        model="fake-model",
    )


@pytest.mark.asyncio
async def test_run_engine_self_test_falls_back_to_packaged_builtin_skill(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("blade_agent.host.self_test.httpx.AsyncClient", _FakeAsyncClient)
    engine = _engine(tmp_path, llm_response=_passing_llm_responses())
    engine.skill_registry = _FakeRegistry(has_skill=False)

    result = await run_engine_self_test(engine)

    assert result["status"] == "healthy"
    assert result["steps"][2]["name"] == "内置自检 Skill"
    assert result["steps"][2]["status"] == "healthy"
    runtime_call = engine._execution_runtime.calls[0]
    assert str(runtime_call[0][0]).endswith("system_smoke_test_registry")


@pytest.mark.asyncio
async def test_run_engine_self_test_returns_ok_when_all_steps_pass(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("blade_agent.host.self_test.httpx.AsyncClient", _FakeAsyncClient)

    result = await run_engine_self_test(_engine(tmp_path, llm_response=_passing_llm_responses()))

    assert result["service"] == "blade-agent"
    assert result["status"] == "healthy"
    assert [step["name"] for step in result["steps"]] == [
        "大模型响应",
        "Skill Registry 连通",
        "内置自检 Skill",
    ]
    skill_step = result["steps"][2]
    assert "input_prompt" not in skill_step
    assert "agent_final_response" not in skill_step
    assert "builtin/系统冒烟测试-已连接技能商店" in skill_step["detail"]
    registry_detail = "remote_configured=true, remote_connected=true, status=200"
    expected_prompt = _smoke_prompt(registry_detail)
    assert f"输入 prompt：{expected_prompt}" in skill_step["detail"]
    assert "智能体最终返回：" in skill_step["detail"]
    assert "tool_import：通过" in skill_step["detail"]
    assert "prompt_received：通过" in skill_step["detail"]
    assert "html_card_payload_schema：通过" in skill_step["detail"]
    assert "url_card_payload_schema：通过" in skill_step["detail"]
    engine = _engine(tmp_path, llm_response=_passing_llm_responses())
    result = await run_engine_self_test(engine)
    runtime_call = engine._execution_runtime.calls[0]
    assert str(runtime_call[0][0]).endswith("system_smoke_test_registry")
    assert runtime_call[0][2]["prompt"] == _smoke_prompt(result["steps"][1]["detail"])


@pytest.mark.asyncio
async def test_run_engine_self_test_marks_llm_step_failed(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("blade_agent.host.self_test.httpx.AsyncClient", _FakeAsyncClient)

    result = await run_engine_self_test(_engine(tmp_path, llm_response=RuntimeError("boom")))

    assert result["status"] == "unhealthy"
    llm_step = result["steps"][0]
    assert llm_step["name"] == "大模型响应"
    assert llm_step["status"] == "unhealthy"
    assert "boom" in llm_step["detail"]


@pytest.mark.asyncio
async def test_run_engine_self_test_marks_skill_json_failure(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("blade_agent.host.self_test.httpx.AsyncClient", _FakeAsyncClient)
    engine = _engine(tmp_path, llm_response=_passing_llm_responses())
    engine._execution_runtime = _FakeRuntime(ToolResult(output="not-json"))

    result = await run_engine_self_test(engine)

    assert result["status"] == "unhealthy"
    skill_step = result["steps"][2]
    assert skill_step["name"] == "内置自检 Skill"
    assert skill_step["status"] == "unhealthy"
    assert "非 JSON" in skill_step["detail"]


@pytest.mark.asyncio
async def test_run_engine_self_test_marks_missing_registry_as_unhealthy(
    tmp_path: Path,
) -> None:
    engine = _engine(tmp_path, llm_response=_passing_llm_responses())
    engine.skill_registry = _FakeRegistry(remote_configured=False)

    result = await run_engine_self_test(engine)

    assert result["status"] == "unhealthy"
    registry_step = result["steps"][1]
    assert registry_step["name"] == "Skill Registry 连通"
    assert registry_step["status"] == "unhealthy"
    assert "未配置" in registry_step["detail"]
    runtime_call = engine._execution_runtime.calls[0]
    assert str(runtime_call[0][0]).endswith("system_smoke_test_local")
    assert runtime_call[0][2]["prompt"] == _smoke_prompt(registry_step["detail"])

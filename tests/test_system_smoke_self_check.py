from __future__ import annotations

import json
from pathlib import Path

import pytest

from blade_agent.host.execution import LocalExecutionRuntime


async def _run_self_check(skill_dir: Path, tmp_path: Path) -> dict[str, object]:
    runtime = LocalExecutionRuntime(tmp_path / "workspace")
    result = await runtime.run_skill_tool(
        skill_dir,
        "run_system_self_check",
        {},
        injections={"session_dir": str(tmp_path / "workspace")},
        env={},
    )
    assert result.is_error is False, result.output
    payload = json.loads(result.output)
    assert isinstance(payload, dict)
    return payload


@pytest.mark.asyncio
async def test_local_system_smoke_self_check_returns_machine_readable_payload(
    tmp_path: Path,
) -> None:
    skill_dir = Path("core/builtin_skills/builtin/system_smoke_test_local").resolve()

    payload = await _run_self_check(skill_dir, tmp_path)

    assert payload["status"] == "healthy"
    assert payload["mode"] == "local"
    assert "input_prompt" not in payload
    assert "agent_final_response" not in payload
    detail = str(payload["detail"])
    assert "输入 prompt：请运行内置系统自检，返回机器可读结果。" in detail
    assert "工具检查结果：" in detail
    assert "内置系统自检完成" in detail
    check_names = {item["name"] for item in payload["checks"]}
    assert {
        "tool_import",
        "session_dir_injection",
        "artifact_write",
        "meta_ui_payload_schema",
    } <= check_names
    for check_name in check_names:
        assert check_name in detail
    assert (tmp_path / "workspace" / ".agent" / "self-test").is_dir()


@pytest.mark.asyncio
async def test_registry_system_smoke_self_check_returns_machine_readable_payload(
    tmp_path: Path,
) -> None:
    skill_dir = Path("core/builtin_skills/builtin/system_smoke_test_registry").resolve()

    payload = await _run_self_check(skill_dir, tmp_path)

    assert payload["status"] == "healthy"
    assert payload["mode"] == "registry"
    assert "input_prompt" not in payload
    assert "agent_final_response" not in payload
    detail = str(payload["detail"])
    assert "输入 prompt：请运行内置系统自检，返回机器可读结果。" in detail
    assert "工具检查结果：" in detail
    assert "内置系统自检完成" in detail
    check_names = {item["name"] for item in payload["checks"]}
    assert {
        "tool_import",
        "prompt_received",
        "html_card_payload_schema",
        "url_card_payload_schema",
    } <= check_names
    for check_name in check_names:
        assert check_name in detail

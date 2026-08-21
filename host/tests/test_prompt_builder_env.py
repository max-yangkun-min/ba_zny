"""Tests for AGENTS.md injection and runtime-context generation in PromptBuilder."""

from __future__ import annotations

import asyncio
from datetime import date
from pathlib import Path

import pytest

from blade_agent.core.runtime.types import ToolSpec
from blade_agent.host.network_env import NetworkEnv
from blade_agent.host.instructions.reader import LocalInstructionFileSystem
from blade_agent.host.instructions.types import InstructionDiscoveryConfig
from blade_agent.host.orchestrator.prompt import PromptBuilder
from blade_agent.host.sessions.modes import ModeId, ModeSpec


_MODE = ModeSpec(id=ModeId.EXECUTING, title="执行", prompt="mode prompt")
_ALL_WEB_TOOLS = ("search:WebSearch", "webfetch:WebFetch")


def _build(
    *,
    network_env: NetworkEnv = NetworkEnv.OFFLINE,
    user_workspace: Path | None = None,
    sandbox_agents_md: str | None = None,
    web_tools: tuple[str, ...] = (),
) -> str:
    builder = PromptBuilder(network_env_getter=lambda: network_env)
    # 提示词以模型实际拿到的工具列表为准，所以这里用 tools 表达有没有联网检索。
    tools = [
        ToolSpec(name=name, display_name=name, description="", parameters={})
        for name in web_tools
    ]
    fs = LocalInstructionFileSystem()
    result = builder.build_prompt(
        mode=_MODE,
        tools=tools,
        base_prompt="base prompt",
        today=date(2026, 5, 24),
        cwd="/root/智能助手工作空间/test-session",
        user_workspace=user_workspace,
        sandbox_agents_md=sandbox_agents_md,
        instruction_config=InstructionDiscoveryConfig(
            host_file_system=fs,
            workspace_file_system=fs,
            home_root=Path.home(),
            workspace_root=user_workspace,
            workspace_cwd=user_workspace,
            home_visible_root=str(Path.home()),
            workspace_visible_root=str(user_workspace or "/workspace"),
        ),
    )
    assert result.assemble_context is not None
    assembly = asyncio.run(builder.assemble(result.assemble_context))
    return "\n\n".join(
        item.result.value.content
        for item in assembly.contexts
        if hasattr(item.result, "value")
        and isinstance(item.result.value.content, str)
    )


# ---------- runtime-context ----------


def test_runtime_context_offline_by_default() -> None:
    prompt = _build()
    assert "<runtime-context>" in prompt
    assert "不能直连互联网" in prompt


def test_runtime_context_china() -> None:
    prompt = _build(network_env=NetworkEnv.CHINA)
    assert "国内互联网" in prompt
    assert "不能直连互联网" not in prompt


def test_runtime_context_international() -> None:
    prompt = _build(network_env=NetworkEnv.INTERNATIONAL)
    assert "全球互联网" in prompt
    assert "不能直连互联网" not in prompt


def test_runtime_context_keeps_direct_access_and_search_independent() -> None:
    """直连能力和联网检索互不推导，任一段都不能替另一段下结论。

    混着说已经出过两轮问题：离线时否定掉可用的检索工具，联网时否定掉可用的
    命令行取数。
    """
    offline_with_search = _build(web_tools=_ALL_WEB_TOOLS)
    assert "不能直连互联网" in offline_with_search
    assert "联网检索：可用" in offline_with_search

    # 机器能直连、只是没有检索工具时，不能让智能体以为什么都查不了，
    # 也不能建议它去用未必存在的手段（规划模式下连 Bash 都没有）。
    online_without_search = _build(network_env=NetworkEnv.INTERNATIONAL)
    assert "全球互联网" in online_without_search
    assert "没有 WebSearch / WebFetch 工具" in online_without_search
    assert "命令行" not in online_without_search


def test_runtime_context_reports_each_web_tool_separately() -> None:
    """两个工具各自可能被 Mode 白名单滤掉，不能坍缩成"有/没有"。"""
    only_search = _build(web_tools=("search:WebSearch",))
    assert "用 WebSearch 搜索资料" in only_search
    assert "当前没有 WebFetch" in only_search
    assert "用 WebFetch" not in only_search.replace("当前没有 WebFetch", "")

    only_fetch = _build(web_tools=("webfetch:WebFetch",))
    assert "用 WebFetch 读取具体网页的正文" in only_fetch
    assert "当前没有 WebSearch" in only_fetch

    both = _build(web_tools=_ALL_WEB_TOOLS)
    assert "当前没有 Web" not in both


# ---------- AGENTS.md injection ----------


def test_agents_md_absent_emits_no_tag(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    workspace = tmp_path / "ws"
    workspace.mkdir()
    prompt = _build(user_workspace=workspace)
    assert "<agent_instructions>" not in prompt


def test_agents_md_home_only(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    home = tmp_path / "home"
    (home / ".agents").mkdir(parents=True)
    (home / ".agents" / "AGENTS.md").write_text("HOME_AGENTS_BODY", encoding="utf-8")
    monkeypatch.setenv("HOME", str(home))

    workspace = tmp_path / "ws"
    workspace.mkdir()

    prompt = _build(user_workspace=workspace)
    assert '<instruction_file scope="home"' in prompt
    assert "HOME_AGENTS_BODY" in prompt
    assert '<instruction_file scope="workspace"' not in prompt


def test_agents_md_sandbox_and_home_both_apply(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    (home / ".agents").mkdir(parents=True)
    (home / ".agents" / "AGENTS.md").write_text("HOME_AGENTS_BODY", encoding="utf-8")
    monkeypatch.setenv("HOME", str(home))

    prompt = _build(sandbox_agents_md="SANDBOX_AGENTS_BODY")
    assert '<instruction_file scope="home"' in prompt
    # Discovery wins over the inline sandbox fallback when HOME is available.
    assert "HOME_AGENTS_BODY" in prompt
    assert "SANDBOX_AGENTS_BODY" not in prompt


def test_agents_md_none_falls_back_to_home(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    (home / ".agents").mkdir(parents=True)
    (home / ".agents" / "AGENTS.md").write_text("HOME_AGENTS_BODY", encoding="utf-8")
    monkeypatch.setenv("HOME", str(home))

    prompt = _build(sandbox_agents_md=None)
    assert '<instruction_file scope="home"' in prompt
    assert "HOME_AGENTS_BODY" in prompt


def test_agents_md_workspace_is_appended_with_sandbox(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path / "empty-home"))
    workspace = tmp_path / "ws"
    workspace.mkdir(parents=True)
    (workspace / "AGENTS.md").write_text("WS_BODY", encoding="utf-8")

    prompt = _build(user_workspace=workspace, sandbox_agents_md="SANDBOX_BODY")
    sandbox_pos = prompt.find("SANDBOX_BODY")
    ws_pos = prompt.find("WS_BODY")
    assert '<instruction_file scope="home"' in prompt
    assert '<instruction_file scope="workspace"' in prompt
    assert 0 <= sandbox_pos < ws_pos


def test_agents_md_workspace_only(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HOME", str(tmp_path / "empty-home"))
    workspace = tmp_path / "ws"
    workspace.mkdir()
    (workspace / "AGENTS.md").write_text("WS_BODY", encoding="utf-8")

    prompt = _build(user_workspace=workspace)
    assert '<instruction_file scope="workspace"' in prompt
    assert "WS_BODY" in prompt
    assert "scope=\"home\"" not in prompt


def test_agents_md_workspace_root_wins_over_legacy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path / "empty-home"))
    workspace = tmp_path / "ws"
    (workspace / ".agents").mkdir(parents=True)
    (workspace / "AGENTS.md").write_text("ROOT_BODY", encoding="utf-8")
    (workspace / ".agents" / "AGENTS.md").write_text(
        "LEGACY_BODY", encoding="utf-8"
    )

    prompt = _build(user_workspace=workspace)
    assert "ROOT_BODY" in prompt
    assert "LEGACY_BODY" not in prompt


def test_agents_md_workspace_falls_back_to_legacy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path / "empty-home"))
    workspace = tmp_path / "ws"
    (workspace / ".agents").mkdir(parents=True)
    (workspace / ".agents" / "AGENTS.md").write_text(
        "LEGACY_BODY", encoding="utf-8"
    )

    prompt = _build(user_workspace=workspace)
    assert "LEGACY_BODY" not in prompt


def test_agents_md_both_present_home_first(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    (home / ".agents").mkdir(parents=True)
    (home / ".agents" / "AGENTS.md").write_text("HOME_BODY", encoding="utf-8")
    monkeypatch.setenv("HOME", str(home))

    workspace = tmp_path / "ws"
    workspace.mkdir(parents=True)
    (workspace / "AGENTS.md").write_text("WS_BODY", encoding="utf-8")

    prompt = _build(user_workspace=workspace)
    home_pos = prompt.find("HOME_BODY")
    ws_pos = prompt.find("WS_BODY")
    assert 0 <= home_pos < ws_pos


def test_agents_md_empty_file_is_skipped(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    (home / ".agents").mkdir(parents=True)
    (home / ".agents" / "AGENTS.md").write_text("   \n\n", encoding="utf-8")
    monkeypatch.setenv("HOME", str(home))

    prompt = _build(user_workspace=None)
    assert "<agent_instructions>" not in prompt


def test_agents_md_invalid_utf8_does_not_raise(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    home = tmp_path / "home"
    (home / ".agents").mkdir(parents=True)
    (home / ".agents" / "AGENTS.md").write_bytes(b"\xff\xfe\xfdnot utf-8")
    monkeypatch.setenv("HOME", str(home))

    with caplog.at_level("WARNING"):
        prompt = _build(user_workspace=None)
    assert "not utf-8" in prompt


# ---------- position relative to other segments ----------


def test_runtime_context_appears_after_agents_md(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    (home / ".agents").mkdir(parents=True)
    (home / ".agents" / "AGENTS.md").write_text("HOME_MARKER", encoding="utf-8")
    monkeypatch.setenv("HOME", str(home))

    prompt = _build(network_env=NetworkEnv.INTERNATIONAL, user_workspace=None)
    assert prompt.find("HOME_MARKER") < prompt.find("<runtime-context>")

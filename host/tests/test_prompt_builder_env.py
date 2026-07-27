"""Tests for AGENTS.md injection and runtime-context generation in PromptBuilder."""

from __future__ import annotations

from datetime import date
from pathlib import Path

import pytest

from blade_agent.host.network_env import NetworkEnv
from blade_agent.host.orchestrator.prompt import PromptBuilder
from blade_agent.host.sessions.modes import ModeId, ModeSpec


_MODE = ModeSpec(id=ModeId.EXECUTING, title="执行", prompt="mode prompt")


def _build(
    *,
    network_env: NetworkEnv = NetworkEnv.OFFLINE,
    user_workspace: Path | None = None,
    sandbox_agents_md: str | None = None,
) -> str:
    builder = PromptBuilder(network_env_getter=lambda: network_env)
    return builder.build_prompt(
        mode=_MODE,
        base_prompt="base prompt",
        today=date(2026, 5, 24),
        cwd="/root/智能助手工作空间/test-session",
        user_workspace=user_workspace,
        sandbox_agents_md=sandbox_agents_md,
    ).system_prompt


# ---------- runtime-context ----------


def test_runtime_context_offline_by_default() -> None:
    prompt = _build()
    assert "<runtime-context>" in prompt
    assert "当前网络状态：离线" in prompt


def test_runtime_context_china() -> None:
    prompt = _build(network_env=NetworkEnv.CHINA)
    assert "国内网络" in prompt
    assert "当前网络状态：离线" not in prompt


def test_runtime_context_international() -> None:
    prompt = _build(network_env=NetworkEnv.INTERNATIONAL)
    assert "国际网络" in prompt
    assert "当前网络状态：离线" not in prompt


# ---------- AGENTS.md injection ----------


def test_agents_md_absent_emits_no_tag(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    workspace = tmp_path / "ws"
    workspace.mkdir()
    prompt = _build(user_workspace=workspace)
    assert "<agents-md" not in prompt


def test_agents_md_home_only(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    home = tmp_path / "home"
    (home / ".agents").mkdir(parents=True)
    (home / ".agents" / "AGENTS.md").write_text("HOME_AGENTS_BODY", encoding="utf-8")
    monkeypatch.setenv("HOME", str(home))

    workspace = tmp_path / "ws"
    workspace.mkdir()

    prompt = _build(user_workspace=workspace)
    assert '<agents-md source="home">' in prompt
    assert "HOME_AGENTS_BODY" in prompt
    assert '<agents-md source="workspace">' not in prompt


def test_agents_md_sandbox_skips_home_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    (home / ".agents").mkdir(parents=True)
    (home / ".agents" / "AGENTS.md").write_text("HOME_AGENTS_BODY", encoding="utf-8")
    monkeypatch.setenv("HOME", str(home))

    prompt = _build(sandbox_agents_md="SANDBOX_AGENTS_BODY")
    assert '<agents-md source="sandbox">' in prompt
    assert "SANDBOX_AGENTS_BODY" in prompt
    assert "HOME_AGENTS_BODY" not in prompt
    assert '<agents-md source="home">' not in prompt


def test_agents_md_none_falls_back_to_home(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    (home / ".agents").mkdir(parents=True)
    (home / ".agents" / "AGENTS.md").write_text("HOME_AGENTS_BODY", encoding="utf-8")
    monkeypatch.setenv("HOME", str(home))

    prompt = _build(sandbox_agents_md=None)
    assert '<agents-md source="home">' in prompt
    assert "HOME_AGENTS_BODY" in prompt


def test_agents_md_workspace_is_appended_with_sandbox(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("HOME", str(tmp_path / "empty-home"))
    workspace = tmp_path / "ws"
    (workspace / ".agents").mkdir(parents=True)
    (workspace / ".agents" / "AGENTS.md").write_text("WS_BODY", encoding="utf-8")

    prompt = _build(user_workspace=workspace, sandbox_agents_md="SANDBOX_BODY")
    sandbox_pos = prompt.find("SANDBOX_BODY")
    ws_pos = prompt.find("WS_BODY")
    assert '<agents-md source="sandbox">' in prompt
    assert '<agents-md source="workspace">' in prompt
    assert 0 <= sandbox_pos < ws_pos


def test_agents_md_workspace_only(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HOME", str(tmp_path / "empty-home"))
    workspace = tmp_path / "ws"
    workspace.mkdir()
    (workspace / "AGENTS.md").write_text("WS_BODY", encoding="utf-8")

    prompt = _build(user_workspace=workspace)
    assert '<agents-md source="workspace">' in prompt
    assert "WS_BODY" in prompt
    assert '<agents-md source="home">' not in prompt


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
    assert "LEGACY_BODY" in prompt


def test_agents_md_both_present_home_first(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home = tmp_path / "home"
    (home / ".agents").mkdir(parents=True)
    (home / ".agents" / "AGENTS.md").write_text("HOME_BODY", encoding="utf-8")
    monkeypatch.setenv("HOME", str(home))

    workspace = tmp_path / "ws"
    (workspace / ".agents").mkdir(parents=True)
    (workspace / ".agents" / "AGENTS.md").write_text("WS_BODY", encoding="utf-8")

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
    assert "<agents-md" not in prompt


def test_agents_md_invalid_utf8_does_not_raise(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    home = tmp_path / "home"
    (home / ".agents").mkdir(parents=True)
    (home / ".agents" / "AGENTS.md").write_bytes(b"\xff\xfe\xfdnot utf-8")
    monkeypatch.setenv("HOME", str(home))

    with caplog.at_level("WARNING"):
        prompt = _build(user_workspace=None)
    assert "<agents-md" not in prompt
    assert any("AGENTS.md" in record.message for record in caplog.records)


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

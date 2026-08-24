"""Tests for BLADE_APPMIRRORD_EXTRA_APP_MOUNT env var parsing."""

from __future__ import annotations

import pytest

from blade_agent.host._engine_runtime import _dev_extra_app_mounts


def test_unset_returns_none(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("BLADE_APPMIRRORD_EXTRA_APP_MOUNT", raising=False)
    assert _dev_extra_app_mounts() is None


def test_single_valid_pair(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_APPMIRRORD_EXTRA_APP_MOUNT", "/opt/tool:/opt/apps/tool")
    assert _dev_extra_app_mounts() == [("/opt/tool", "/opt/apps/tool")]


def test_multiple_pairs(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(
        "BLADE_APPMIRRORD_EXTRA_APP_MOUNT",
        "/opt/a:/opt/apps/a,/opt/b:/opt/apps/b",
    )
    assert _dev_extra_app_mounts() == [
        ("/opt/a", "/opt/apps/a"),
        ("/opt/b", "/opt/apps/b"),
    ]


def test_pair_without_colon_is_skipped(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_APPMIRRORD_EXTRA_APP_MOUNT", "no-colon-here")
    assert _dev_extra_app_mounts() is None


def test_empty_host_path_is_rejected(monkeypatch: pytest.MonkeyPatch) -> None:
    # 真实的配置事故：漏写宿主路径，冒号前面是空的。不能被当成合法配置收下——
    # 下游 Path("") 会解析成 blade-agent 进程自己的当前工作目录，把它当成一条
    # 合法挂载只读绑进沙盒（Codex review 指出的问题）。
    monkeypatch.setenv("BLADE_APPMIRRORD_EXTRA_APP_MOUNT", ":/opt/apps/tool")
    assert _dev_extra_app_mounts() is None


def test_empty_container_path_is_rejected(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_APPMIRRORD_EXTRA_APP_MOUNT", "/opt/tool:")
    assert _dev_extra_app_mounts() is None


def test_invalid_pair_does_not_drop_valid_siblings(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(
        "BLADE_APPMIRRORD_EXTRA_APP_MOUNT",
        ":/opt/apps/broken,/opt/good:/opt/apps/good",
    )
    assert _dev_extra_app_mounts() == [("/opt/good", "/opt/apps/good")]

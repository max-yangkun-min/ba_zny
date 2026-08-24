"""`default_appmirrord_binary_path` 过期重建失败时的回退行为。

今天实测踩到的真实 bug：appmirrord 的重建分支跟 blade-cli/browserd 不同，没有
`... or candidate` 兜底——重建失败（工具链缺失/竞态/源码只读）时直接返回 None，
appmirrord 从沙盒里彻底消失，而不是退回到仍然可用的旧二进制。

`default_appmirrord_binary_path` 内部靠遍历 `Path(__file__).resolve().parents`
定位真实仓库的 `appmirrord/` 目录，不好注入一个假目录——直接对着本仓库真实的
`appmirrord/dist/blade-appmirrord`（此时应该已经由 CI/本地构建产出）跑，只
monkeypatch "是否过期" 和 "重建结果" 这两个协作点。
"""

from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.host.sandbox import _docker_helpers as helpers


def _real_candidate() -> Path:
    for parent in Path(helpers.__file__).resolve().parents:
        candidate = parent / "appmirrord" / "dist" / "blade-appmirrord"
        if candidate.is_file():
            return candidate
    pytest.skip("appmirrord/dist/blade-appmirrord 未构建，跳过（本地先 make dist）")


def test_stale_binary_falls_back_to_existing_when_rebuild_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    candidate = _real_candidate()
    monkeypatch.setattr(helpers, "blade_cli_binary_is_stale", lambda *_a, **_k: True)
    monkeypatch.setattr(helpers, "build_default_go_binary", lambda *_a, **_k: None)

    result = helpers.default_appmirrord_binary_path(build_if_missing=True)

    assert result == candidate


def test_stale_binary_uses_rebuilt_binary_when_rebuild_succeeds(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _real_candidate()
    rebuilt = tmp_path / "freshly-built-appmirrord"
    rebuilt.write_bytes(b"new-binary")

    monkeypatch.setattr(helpers, "blade_cli_binary_is_stale", lambda *_a, **_k: True)
    monkeypatch.setattr(
        helpers, "build_default_go_binary", lambda *_a, **_k: rebuilt
    )

    result = helpers.default_appmirrord_binary_path(build_if_missing=True)

    assert result == rebuilt


def test_non_stale_binary_returned_without_rebuilding(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    candidate = _real_candidate()
    monkeypatch.setattr(helpers, "blade_cli_binary_is_stale", lambda *_a, **_k: False)

    def _fail_if_called(*_a: object, **_k: object) -> Path:
        raise AssertionError("非过期二进制不应该触发重建")

    monkeypatch.setattr(helpers, "build_default_go_binary", _fail_if_called)

    result = helpers.default_appmirrord_binary_path(build_if_missing=True)

    assert result == candidate

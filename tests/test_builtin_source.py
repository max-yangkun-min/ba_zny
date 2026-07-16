"""验证内置 skill 的配置门控：blade_requires_config 未开启时不发布。

背景（issue #1273）：sandbox_browser_mirror_enabled 关闭时 chrome CLI 不会注入
沙盒，但 browser skill 仍被铺进 ~/.agents/skills 并被检索推荐，agent 照文档跑
`chrome ...` 直接 command not found。门控在 iter_builtin_skill_dirs 源头生效——
不铺设即不进 <available_skills> / blade skill search。
"""

from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.host.skills import builtin_source
from blade_agent.host.skills.builtin_source import iter_builtin_skill_dirs

_FLAG_ENV = "BLADE_SANDBOX_BROWSER_MIRROR_ENABLED"


def _make_skill(root: Path, name: str, frontmatter_lines: list[str]) -> Path:
    skill_dir = root / name
    skill_dir.mkdir(parents=True)
    (skill_dir / "SKILL.md").write_text(
        "---\n" + "\n".join(frontmatter_lines) + "\n---\n\n# " + name + "\n",
        encoding="utf-8",
    )
    return skill_dir


@pytest.fixture()
def fake_root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "builtin"
    root.mkdir()
    monkeypatch.setattr(builtin_source, "builtin_skills_root", lambda: root)
    return root


def _set_flag(monkeypatch: pytest.MonkeyPatch, value: str | None) -> None:
    # 覆盖开发机 .env 可能带入的取值，保证用例两个方向都可控。
    monkeypatch.delenv("sandbox_browser_mirror_enabled", raising=False)
    if value is None:
        monkeypatch.delenv(_FLAG_ENV, raising=False)
    else:
        monkeypatch.setenv(_FLAG_ENV, value)


def test_gated_skill_excluded_when_flag_off(
    fake_root: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    _make_skill(fake_root, "plain", ["blade_builtin: true", "name: plain"])
    _make_skill(
        fake_root,
        "gated",
        [
            "blade_builtin: true",
            "blade_requires_config: sandbox_browser_mirror_enabled",
            "name: gated",
        ],
    )
    _set_flag(monkeypatch, "false")

    names = [d.name for d in iter_builtin_skill_dirs()]
    assert names == ["plain"]


def test_gated_skill_excluded_by_default(
    fake_root: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 配置项默认 false：完全不设置环境变量时同样不发布。
    _make_skill(
        fake_root,
        "gated",
        ["blade_requires_config: sandbox_browser_mirror_enabled", "name: gated"],
    )
    _set_flag(monkeypatch, None)

    assert iter_builtin_skill_dirs() == []


def test_gated_skill_included_when_flag_on(
    fake_root: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    _make_skill(fake_root, "plain", ["blade_builtin: true", "name: plain"])
    _make_skill(
        fake_root,
        "gated",
        [
            "blade_builtin: true",
            "blade_requires_config: sandbox_browser_mirror_enabled",
            "name: gated",
        ],
    )
    _set_flag(monkeypatch, "true")

    names = [d.name for d in iter_builtin_skill_dirs()]
    assert names == ["gated", "plain"]


def test_unknown_config_flag_fails_closed(
    fake_root: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    _make_skill(
        fake_root,
        "typo",
        ["blade_requires_config: no_such_config_field", "name: typo"],
    )
    _set_flag(monkeypatch, "true")

    assert iter_builtin_skill_dirs() == []


def test_browser_skill_declares_mirror_gate(monkeypatch: pytest.MonkeyPatch) -> None:
    """真实内置 browser skill 必须挂在 sandbox_browser_mirror_enabled 开关下。"""
    root = builtin_source.builtin_skills_root()
    assert root is not None
    browser_md = root / "browser" / "SKILL.md"
    head = browser_md.read_text(encoding="utf-8").split("---", 2)[1]
    assert "blade_requires_config: sandbox_browser_mirror_enabled" in head

    _set_flag(monkeypatch, "false")
    assert "browser" not in [d.name for d in iter_builtin_skill_dirs()]

    _set_flag(monkeypatch, "true")
    assert "browser" in [d.name for d in iter_builtin_skill_dirs()]

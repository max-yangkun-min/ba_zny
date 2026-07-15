"""验证全局 agent home 铺设：tar 层级正确、mkdir 父目录、AGENTS.md 复制。"""

from __future__ import annotations

import io
import tarfile
from pathlib import Path

import pytest

from blade_agent.host.sandbox import _docker_agent_home
from blade_agent.host.sandbox._docker_agent_home import (
    _has_builtin_marker,
    install_agent_home,
    prepare_temp_agent_home,
)


class _FakeExecResult:
    def __init__(self) -> None:
        self.exit_code = 0
        self.output = b""


def test_builtin_marker_supports_legacy_and_standard_metadata() -> None:
    assert _has_builtin_marker("---\nblade_builtin: true\n---\n")
    assert _has_builtin_marker("---\nmetadata:\n  blade_builtin: true\n---\n")
    assert not _has_builtin_marker("---\nname: user-skill\n---\n")


class _FakeContainer:
    def __init__(self) -> None:
        self.exec_calls: list[list[str]] = []
        self.exec_workdirs: list[str] = []
        self.put_calls: list[tuple[str, bytes]] = []

    def exec_run(self, cmd, *, workdir):  # noqa: ANN001
        self.exec_calls.append(cmd)
        self.exec_workdirs.append(workdir)
        return _FakeExecResult()

    def put_archive(self, path, data):  # noqa: ANN001
        self.put_calls.append((path, data))
        return True


@pytest.mark.asyncio
async def test_install_agent_home_lays_builtin_flat(tmp_path, monkeypatch):
    # 构造两个假内置 skill 目录
    for name in ("blade-cli", "mcp2cli"):
        d = tmp_path / name
        d.mkdir()
        (d / "SKILL.md").write_text(f"# {name}\n", encoding="utf-8")

    monkeypatch.setattr(
        _docker_agent_home, "iter_builtin_skill_dirs",
        lambda: [tmp_path / "blade-cli", tmp_path / "mcp2cli"],
    )

    container = _FakeContainer()
    await install_agent_home(container)

    # mkdir + cp 阶段：父目录是 /root/.agents/skills
    assert container.exec_calls, "应执行 mkdir/cp"
    setup_cmd = " ".join(container.exec_calls[0])
    assert "/root/.agents/skills" in setup_cmd
    assert "/opt/blade/sandbox-meta/AGENTS.md" in setup_cmd
    assert set(container.exec_workdirs) == {"/root"}

    # put_archive：目标父目录 + tar 顶层 entry 为 <name>/...，不出现 <name>/<name>
    assert len(container.put_calls) == 1
    target, data = container.put_calls[0]
    assert target == "/root/.agents/skills"
    with tarfile.open(fileobj=io.BytesIO(data)) as tar:
        names = tar.getnames()
    assert "blade-cli/SKILL.md" in names
    assert "mcp2cli/SKILL.md" in names
    assert not any(n.startswith("blade-cli/blade-cli") for n in names)


@pytest.mark.asyncio
async def test_install_agent_home_reuses_builtin_archive(tmp_path, monkeypatch):
    builtin = tmp_path / "builtin"
    builtin.mkdir()
    (builtin / "SKILL.md").write_text("# builtin\n", encoding="utf-8")
    monkeypatch.setattr(_docker_agent_home, "iter_builtin_skill_dirs", lambda: [builtin])
    _docker_agent_home._builtin_skills_archive_cache.clear()
    real_open = _docker_agent_home.tarfile.open
    builds = 0

    def counting_open(*args, **kwargs):  # noqa: ANN002, ANN003
        nonlocal builds
        if kwargs.get("mode") == "w":
            builds += 1
        return real_open(*args, **kwargs)

    monkeypatch.setattr(_docker_agent_home.tarfile, "open", counting_open)

    await install_agent_home(_FakeContainer())
    await install_agent_home(_FakeContainer())

    assert builds == 1


class _ReconcileContainer:
    """模拟容器：ls 返回现有目录；grep blade_builtin 对 builtin_flagged 返回 0。"""

    def __init__(self, existing: list[str], builtin_flagged: set[str]) -> None:
        self._existing = existing
        self._flagged = builtin_flagged
        self.rm_targets: list[str] = []
        self.put_calls: list[tuple[str, bytes]] = []

    def exec_run(self, cmd, *, workdir):  # noqa: ANN001
        assert workdir == "/root"
        script = cmd[-1] if isinstance(cmd, list) else str(cmd)
        res = _FakeExecResult()
        if script.strip().startswith("ls -1"):
            res.output = ("\n".join(self._existing) + "\n").encode("utf-8")
        elif "grep -" in script and "blade_builtin" in script:
            # 路径里含某个 flagged 名字 → 命中（exit 0），否则 exit 1
            res.exit_code = 0 if any(f"/{n}/" in script for n in self._flagged) else 1
        elif script.strip().startswith("rm -rf"):
            self.rm_targets.append(script.split("rm -rf", 1)[1].strip())
        return res

    def put_archive(self, path, data):  # noqa: ANN001
        self.put_calls.append((path, data))
        return True


@pytest.mark.asyncio
async def test_install_agent_home_reconciles_removed_builtin(tmp_path, monkeypatch):
    # 当前内置只有 blade-cli；容器里还残留 old-builtin（带 blade_builtin 标记的旧内置）
    # 和 agent-browser（用户 npx -g 装的，无标记）
    d = tmp_path / "blade-cli"
    d.mkdir()
    (d / "SKILL.md").write_text("# blade-cli\n", encoding="utf-8")
    monkeypatch.setattr(
        _docker_agent_home, "iter_builtin_skill_dirs",
        lambda: [tmp_path / "blade-cli"],
    )

    container = _ReconcileContainer(
        existing=["blade-cli", "old-builtin", "agent-browser"],
        builtin_flagged={"blade-cli", "old-builtin"},  # 这俩 SKILL.md 带 blade_builtin
    )
    await install_agent_home(container)

    # old-builtin 被删（带标记=内置、本次不再发布）；blade-cli 不删（本次仍发布，跳过）；
    # agent-browser 无标记 → 永远不会被删（用户 npx -g 装的受保护）
    assert any("old-builtin" in t for t in container.rm_targets)
    assert not any("blade-cli" in t for t in container.rm_targets)
    assert not any("agent-browser" in t for t in container.rm_targets)


@pytest.mark.asyncio
async def test_install_agent_home_skips_prepared_content() -> None:
    container = _FakeContainer()

    await install_agent_home(container, content_prepared=True)

    assert len(container.exec_calls) == 1
    assert container.put_calls == []


def test_prepare_temp_agent_home_preserves_user_skills_and_generates_cli(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    builtin = tmp_path / "sources" / "builtin-now"
    builtin.mkdir(parents=True)
    (builtin / "SKILL.md").write_text("blade_builtin: true\nnew", encoding="utf-8")
    home = tmp_path / "home"
    skills = home / ".agents" / "skills"
    old_builtin = skills / "builtin-old"
    user_skill = skills / "user-skill"
    old_builtin.mkdir(parents=True)
    user_skill.mkdir(parents=True)
    (old_builtin / "SKILL.md").write_text("blade_builtin: true\n", encoding="utf-8")
    (user_skill / "SKILL.md").write_text("name: user-skill\n", encoding="utf-8")
    cli = tmp_path / "blade"
    cli.write_text("binary", encoding="utf-8")
    _docker_agent_home._blade_cli_skill_cache.clear()
    calls = 0

    def generate(*args, **kwargs):  # noqa: ANN002, ANN003
        nonlocal calls
        calls += 1
        return type("Result", (), {"stdout": "# blade cli\n"})()

    monkeypatch.setattr(_docker_agent_home, "iter_builtin_skill_dirs", lambda: [builtin])
    monkeypatch.setattr(_docker_agent_home.subprocess, "run", generate)

    assert prepare_temp_agent_home(home, cli) is True
    assert prepare_temp_agent_home(home, cli) is True

    assert not old_builtin.exists()
    assert (user_skill / "SKILL.md").is_file()
    assert (skills / "builtin-now" / "SKILL.md").read_text(encoding="utf-8").endswith("new")
    assert (skills / "blade-cli" / "SKILL.md").read_text(encoding="utf-8") == "# blade cli\n"
    assert calls == 1

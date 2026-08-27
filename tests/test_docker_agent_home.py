from __future__ import annotations

import os
import subprocess
from pathlib import Path

import pytest

from blade_agent.host.sandbox._docker_agent_home import (
    GIT_IDENTITY_SETUP_COMMAND,
    build_anonymous_git_email,
    install_agent_home,
    normalize_git_user_name,
)


class _FakeExecResult:
    exit_code = 0
    output = b""


class _FakeContainer:
    def __init__(self) -> None:
        self.exec_calls: list[list[str]] = []

    def exec_run(self, command):  # noqa: ANN001
        self.exec_calls.append(command)
        return _FakeExecResult()


@pytest.mark.asyncio
async def test_install_agent_home_writes_sandbox_desc_and_fills_git_identity() -> None:
    container = _FakeContainer()

    await install_agent_home(
        container,
        user_id="internal-user-42",
        user_name=" 张三\n'$(touch /tmp/not-run)' ",
    )

    assert len(container.exec_calls) == 1
    exec_args = container.exec_calls[0]
    command = exec_args[2]
    # 沙盒说明写自己的路径，不再覆盖用户的全局 AGENTS.md。
    assert "cp /opt/blade/sandbox-meta/AGENTS.md /root/.blade/SANDBOX_DESC.md" in command
    assert "cp /opt/blade/sandbox-meta/AGENTS.md /root/.agents/AGENTS.md" not in command
    # 唯一的判据：能逐字节证明是当前清单的拷贝才移开，其余一律原样留着生效。
    # 认不出来的老版本平台拷贝和用户自己改过的文件无法区分，误判会让用户的规则
    # 悄悄失效，代价比留一份过时清单大得多。
    assert (
        "cmp -s /opt/blade/sandbox-meta/AGENTS.md /root/.agents/AGENTS.md"
        " && mv -f /root/.agents/AGENTS.md /root/.agents/AGENTS.md.platform-backup"
        in command
    )
    # 移开也不删：证明成立时同样保留可恢复的备份。
    assert "rm -f /root/.agents/AGENTS.md" not in command
    assert "git config --global --includes --get user.name" in command
    assert "git config --global --includes --get user.email" in command
    assert exec_args[4] == "张三 '$(touch /tmp/not-run)'"
    assert exec_args[5] == build_anonymous_git_email("internal-user-42")
    assert "internal-user-42@" not in exec_args[5]


def test_git_identity_is_stable_private_and_user_specific() -> None:
    first = build_anonymous_git_email("internal-user-42")

    assert first == build_anonymous_git_email("internal-user-42")
    assert first != build_anonymous_git_email("internal-user-43")
    assert first.startswith("user-")
    assert first.endswith("@users.noreply.blade.local")
    assert "internal-user-42" not in first


def test_git_user_name_normalization_preserves_unicode_and_removes_controls() -> None:
    assert normalize_git_user_name("  张三\n\t产品经理  ") == "张三 产品经理"
    assert normalize_git_user_name("\0张\x1b\u200b\u202e\ud800三") == "张三"
    assert normalize_git_user_name(" \n\t ") == "Blade User"
    assert normalize_git_user_name("private@example.com") == "Blade User"


def test_git_identity_command_is_safe_and_preserves_existing_values(
    tmp_path: Path,
) -> None:
    env = {**os.environ, "HOME": str(tmp_path)}
    marker = tmp_path / "must-not-run"
    initial_name = f"张三; touch {marker}"
    initial_email = build_anonymous_git_email("internal-user-42")

    subprocess.run(
        [
            "sh",
            "-c",
            GIT_IDENTITY_SETUP_COMMAND,
            "blade-agent-home",
            initial_name,
            initial_email,
        ],
        check=True,
        env=env,
    )
    assert not marker.exists()
    assert (
        subprocess.check_output(
            ["git", "config", "--global", "--get", "user.name"],
            env=env,
            text=True,
        ).strip()
        == initial_name
    )

    subprocess.run(
        ["git", "config", "--global", "user.name", "用户自定义姓名"],
        check=True,
        env=env,
    )
    subprocess.run(
        ["git", "config", "--global", "user.email", "custom@example.test"],
        check=True,
        env=env,
    )
    subprocess.run(
        [
            "sh",
            "-c",
            GIT_IDENTITY_SETUP_COMMAND,
            "blade-agent-home",
            "其他姓名",
            "other@users.noreply.blade.local",
        ],
        check=True,
        env=env,
    )

    assert (
        subprocess.check_output(
            ["git", "config", "--global", "--get", "user.name"],
            env=env,
            text=True,
        ).strip()
        == "用户自定义姓名"
    )
    assert (
        subprocess.check_output(
            ["git", "config", "--global", "--get", "user.email"],
            env=env,
            text=True,
        ).strip()
        == "custom@example.test"
    )


def test_git_identity_command_honors_included_global_identity(
    tmp_path: Path,
) -> None:
    env = {**os.environ, "HOME": str(tmp_path)}
    included_config = tmp_path / "identity.gitconfig"
    subprocess.run(
        ["git", "config", "--file", str(included_config), "user.name", "包含文件姓名"],
        check=True,
        env=env,
    )
    subprocess.run(
        [
            "git",
            "config",
            "--file",
            str(included_config),
            "user.email",
            "included@example.test",
        ],
        check=True,
        env=env,
    )
    subprocess.run(
        ["git", "config", "--global", "include.path", str(included_config)],
        check=True,
        env=env,
    )

    subprocess.run(
        [
            "sh",
            "-c",
            GIT_IDENTITY_SETUP_COMMAND,
            "blade-agent-home",
            "默认姓名",
            "default@users.noreply.blade.local",
        ],
        check=True,
        env=env,
    )

    assert (
        subprocess.check_output(
            ["git", "config", "--global", "--includes", "--get", "user.name"],
            env=env,
            text=True,
        ).strip()
        == "包含文件姓名"
    )
    assert (
        subprocess.check_output(
            ["git", "config", "--global", "--includes", "--get", "user.email"],
            env=env,
            text=True,
        ).strip()
        == "included@example.test"
    )
    assert (
        subprocess.run(
            ["git", "config", "--global", "--get", "user.name"],
            check=False,
            env=env,
            capture_output=True,
        ).returncode
        == 1
    )


def test_git_identity_command_replaces_blank_configured_values(
    tmp_path: Path,
) -> None:
    env = {**os.environ, "HOME": str(tmp_path)}
    subprocess.run(
        ["git", "config", "--global", "user.name", "   "],
        check=True,
        env=env,
    )
    subprocess.run(
        ["git", "config", "--global", "user.email", "\t"],
        check=True,
        env=env,
    )

    subprocess.run(
        [
            "sh",
            "-c",
            GIT_IDENTITY_SETUP_COMMAND,
            "blade-agent-home",
            "Blade User",
            "default@users.noreply.blade.local",
        ],
        check=True,
        env=env,
    )

    assert (
        subprocess.check_output(
            ["git", "config", "--global", "--get", "user.name"],
            env=env,
            text=True,
        ).strip()
        == "Blade User"
    )
    assert (
        subprocess.check_output(
            ["git", "config", "--global", "--get", "user.email"],
            env=env,
            text=True,
        ).strip()
        == "default@users.noreply.blade.local"
    )

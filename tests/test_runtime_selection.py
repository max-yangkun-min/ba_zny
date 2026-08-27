import pytest

from blade_agent.server.runtime_selection import parse_native_runtime_selection


def test_parse_native_runtime_selection() -> None:
    assert parse_native_runtime_selection("native:dmi_123:rt_codex") == (
        "dmi_123",
        "rt_codex",
    )


def test_parse_native_runtime_selection_rejects_legacy_and_malformed_values() -> None:
    assert parse_native_runtime_selection("sandbox") is None
    assert parse_native_runtime_selection("dmi_123") is None
    assert parse_native_runtime_selection("native:dmi_123") is None
    assert parse_native_runtime_selection("native::rt_codex") is None


def test_native_runtime_is_daemon_backed() -> None:
    """native 会话的文件和命令也在 daemon 那台机器上。

    平台里所有"这个会话在不在本机"的判断都收敛到这个谓词；漏判会把 native
    会话当成本地沙盒，静默读到空目录、把上传写到错的机器上。
    """
    from blade_agent.host.sessions import is_daemon_backed

    assert is_daemon_backed("daemon")
    assert is_daemon_backed("native")
    assert not is_daemon_backed("sandbox")
    assert not is_daemon_backed(None)
    assert not is_daemon_backed("")


def test_native_project_runtime_takes_the_daemon_workspace_path() -> None:
    """native 默认运行环境创建软件工厂项目时不能走本机分支。

    本机分支断言 host_home 存在，而 native 的 ProjectRuntime 只有 daemon 上的
    home_path，之前会直接 500。
    """
    from blade_agent.server.routes._agent_board_runtime_binding import ProjectRuntime
    from blade_agent.server.routes.agent_board import _reject_platform_state_workspace

    runtime = ProjectRuntime(
        runtime_type="native",
        home_path="/home/alice",
        user_id="u1",
        daemon_id="dmi_1",
        agent_runtime_id="rt_codex",
        daemon_os="linux",
    )

    # 普通目录放行
    _reject_platform_state_workspace(runtime, "projects/年度经营")

    with pytest.raises(Exception) as excinfo:
        _reject_platform_state_workspace(runtime, "/home/alice/.blade/runtime")
    assert "平台状态目录" in str(excinfo.value)

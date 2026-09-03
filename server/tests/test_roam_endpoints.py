"""Roam 命令结果的解析与失败判定。

这两件事都发生在服务端拿到 daemon 命令输出之后：地址要挑 B 电脑真的连得上的那个，
失败的命令要变成 API 错误而不是一个"成功"的响应。
"""

import pytest
from fastapi import HTTPException

from blade_agent.server.routes.daemon import _roam_checked, _roam_lan_host, _between


def test_reads_lan_address_the_daemon_reported() -> None:
    assert _roam_lan_host("__ROAM_IP__192.168.1.20__ROAM_IP_END__") == "192.168.1.20"


def test_falls_back_to_loopback_when_no_usable_address() -> None:
    # 探测不到、回环地址和 0.0.0.0 都不能给 B 电脑用，退回本机场景仍然可用的地址。
    assert _roam_lan_host("__ROAM_IP____ROAM_IP_END__") == "127.0.0.1"
    assert _roam_lan_host("__ROAM_IP__127.0.0.1__ROAM_IP_END__") == "127.0.0.1"
    assert _roam_lan_host("__ROAM_IP__0.0.0.0__ROAM_IP_END__") == "127.0.0.1"
    assert _roam_lan_host("no markers at all") == "127.0.0.1"


def test_ignores_anything_that_is_not_an_address() -> None:
    assert _roam_lan_host("__ROAM_IP__ifconfig: not found__ROAM_IP_END__") == "127.0.0.1"


def test_reads_version_between_markers() -> None:
    assert _between("x__ROAM_VERSION__ roam 1.2 __ROAM_VERSION_END__y", "__ROAM_VERSION__", "__ROAM_VERSION_END__") == "roam 1.2"
    assert _between("nothing here", "__ROAM_VERSION__", "__ROAM_VERSION_END__") == ""


def test_successful_command_passes_through() -> None:
    result = {"exit_code": 0, "output": "done", "timed_out": False}
    assert _roam_checked(result, "启动 Roam") is result


def test_missing_binary_becomes_a_business_error() -> None:
    with pytest.raises(HTTPException) as exc:
        _roam_checked({"exit_code": 127, "output": "", "timed_out": False}, "启动 Roam")
    assert exc.value.status_code == 400
    assert "安装" in exc.value.detail


def test_failed_command_reports_its_output() -> None:
    with pytest.raises(HTTPException) as exc:
        _roam_checked({"exit_code": 1, "output": "bind: address in use", "timed_out": False}, "启动 Roam")
    assert exc.value.status_code == 400
    assert "bind: address in use" in exc.value.detail


def test_timed_out_command_is_not_reported_as_success() -> None:
    with pytest.raises(HTTPException) as exc:
        _roam_checked({"exit_code": 0, "output": "", "timed_out": True}, "安装 Roam")
    assert exc.value.status_code == 504

"""一键安装脚本里那些踩过坑的地方。

Windows 分支有两条隐形约束：不能直接写正在运行的 exe，以及脚本会被某些
curl/PowerShell 组合压成一行——两条违反了都不报错，只在用户机器上装不上。
"""

import pytest
from fastapi import HTTPException

from blade_agent.server.routes.daemon import install_script


def windows_script() -> str:
    return install_script("windows-amd64").body.decode()


def test_windows_never_downloads_onto_the_running_binary() -> None:
    script = windows_script()
    assert "-OutFile $staged" in script
    assert "-OutFile $target" not in script


def test_windows_moves_the_running_binary_aside_before_replacing_it() -> None:
    # Windows 不让写正在运行的 exe，但允许改名。顺序必须是：下到 .new →
    # 把在跑的挪到 .old → 再把 .new 移到位。
    script = windows_script()
    download = script.index("Invoke-WebRequest")
    move_aside = script.index("Move-Item $target $backup")
    move_in = script.index("Move-Item $staged $target")
    assert download < move_aside < move_in


def test_windows_tells_the_user_what_to_do_when_the_binary_is_locked() -> None:
    script = windows_script()
    assert "请先停止连接程序再重装" in script
    # 挪不动就得把下了一半的 .new 清掉，不然下次安装会拿它当成品
    assert "Remove-Item $staged" in script


def test_windows_statements_survive_being_flattened_to_one_line() -> None:
    # 一键安装是 ScriptBlock::Create((curl.exe ...))，某些组合会把换行吃掉；
    # 每条语句自己带分号，压成一行才还能解析。
    for line in windows_script().splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        assert stripped.endswith(";"), f"这行压成一行后会和下一条粘住：{stripped}"


def test_unix_still_stages_through_a_temp_file() -> None:
    script = install_script("linux-amd64").body.decode()
    assert '-o "$tmp"' in script
    assert 'mv -f "$tmp" "$target"' in script


def test_unknown_platform_is_rejected() -> None:
    with pytest.raises(HTTPException) as exc:
        install_script("plan9-amd64")
    assert exc.value.status_code == 404

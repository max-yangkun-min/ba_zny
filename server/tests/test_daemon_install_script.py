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
    assert '-o "$staged"' in script
    assert '-o "$target"' not in script


def test_windows_moves_the_running_binary_aside_before_replacing_it() -> None:
    # Windows 不让写正在运行的 exe，但允许改名。顺序必须是：下到 .new →
    # 把在跑的挪到 .old → 再把 .new 移到位。
    script = windows_script()
    download = script.index("curl.exe")
    move_aside = script.index("Move-Item $target $backup")
    move_in = script.index("Move-Item $staged $target")
    assert download < move_aside < move_in


def test_windows_downloads_with_curl_not_invoke_webrequest() -> None:
    """Invoke-WebRequest 走 .NET 流式读取，13MB 的 exe 会卡在「正在接收 Web 数据流」。

    curl.exe 是 Win10 1803+ 自带，和浏览器直下同一量级；退回去只会静默地变慢。
    """
    script = windows_script()
    assert "curl.exe" in script
    assert "Invoke-WebRequest" not in script
    # curl 失败时 PowerShell 默认不报错，必须自己查退出码，否则会把空文件当成安装成功。
    assert "$LASTEXITCODE" in script


def test_windows_tells_the_user_what_to_do_when_the_binary_is_locked() -> None:
    script = windows_script()
    assert "请先停止连接程序再重装" in script
    assert "Remove-Item $staged" in script


def test_windows_statements_survive_being_flattened_to_one_line() -> None:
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

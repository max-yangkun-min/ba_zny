from blade_agent.server.roam_platform import select_roam_asset


def test_selects_native_macos_assets() -> None:
    assert select_roam_asset("Darwin", "arm64").filename == "roam-darwin-arm64"
    assert select_roam_asset("macOS", "x86_64").filename == "roam-darwin-amd64"


def test_selects_only_native_windows_amd64() -> None:
    assert select_roam_asset("Windows", "x64").filename == "roam-windows-amd64.exe"
    assert select_roam_asset("Windows", "arm64") is None


def test_rejects_unknown_platforms_instead_of_using_wsl() -> None:
    assert select_roam_asset("linux", "amd64") is None
    assert select_roam_asset("windows", "riscv64") is None


"""Path handling for remote computer RPCs."""
from pathlib import PurePosixPath, PureWindowsPath

def daemon_native_path(root: str, *parts: str) -> str:
    path_type = (
        PureWindowsPath
        if PureWindowsPath(root).drive or "\\" in root
        else PurePosixPath
    )
    return str(path_type(root).joinpath(*parts))



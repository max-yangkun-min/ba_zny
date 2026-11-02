"""Phone component metadata, credentials and bundled scrcpy asset discovery."""

from __future__ import annotations
import logging
from dataclasses import dataclass
from pathlib import Path

logger = logging.getLogger(__name__)
_mobiled_token_memo: dict[str, str] = {}

MOBILED_CONTAINER_PATH = "/usr/local/bin/blade-mobiled"
#: 控制端口：HTTP 控制面 + WHEP 信令。发布到宿主回环，与 browserd 同形。
MOBILED_CONTROL_PORT = 6410
MOBILED_LOG_PATH = "/tmp/blade-mobiled.log"
MOBILED_TOKEN_CONTAINER_PATH = "/tmp/blade-mobiled.token"
MOBILED_ALIVE_TTL_SEC = 60.0
#: mobiled 从容器里这个路径取 scrcpy-server（由 BA 注入，见 resolve_scrcpy_server）。
#:
#: 必须和注入的目标目录一致：SandboxAsset 只能指定文件名，落点由
#: put_assets_if_changed 的 dest 决定，而它和 mobiled 二进制共用 /usr/local/bin。
#: 写成 /usr/local/lib 的话文件确实注入进去了、mobiled 也确实起了，但采集启动时
#: 报 "scrcpy-server not found"——而日志看起来像没注入成功，排查会跑偏。
MOBILED_SCRCPY_SERVER_PATH = "/usr/local/bin/scrcpy-server"

#: 仓库里随代码一起分发的 scrcpy-server。文件名带版本号：scrcpy 的客户端和
#: 服务端协议按版本对齐，同名文件换了内容却看不出来时，排查会非常难受。
#:
#: 为什么放进仓库而不是构建时下载：它是 Android 的 DEX 包（zip），跟宿主和
#: 沙盒的 CPU 架构都无关，一份文件到处能用；而本项目要求离线部署也能构建，
#: 构建期 curl 一个外网地址不成立。
SCRCPY_SERVER_BUNDLED = "builtin/third-party/scrcpy-server-4.1"

#: 本机装了 scrcpy 时也能用。排在仓库那份后面——版本跟 mobiled 对齐的那份
#: 优先，这样开发者机器上装的是别的版本也不会莫名覆盖。
SCRCPY_SERVER_CANDIDATES = (
    "/opt/homebrew/share/scrcpy/scrcpy-server",
    "/usr/local/share/scrcpy/scrcpy-server",
    "/usr/share/scrcpy/scrcpy-server",
)


def _repo_root() -> Path:
    """仓库根目录。

    从本文件反推：host/src/blade_agent/host/sandbox/mobiled.py 往上数
    六级。打包成原生扩展后 __file__ 仍指向同一位置。
    """
    return Path(__file__).resolve().parents[5]




def resolve_scrcpy_server() -> Path | None:
    """定位 scrcpy-server。

    版本必须和 ``capture.DefaultScrcpyVersion`` 一致：scrcpy 的客户端和服务端
    协议是按版本对齐的，版本不匹配时手机那头会启动失败，而错误信息通常只是
    "server did not start"，看不出是版本问题。
    """
    import os

    override = (os.environ.get("SCRCPY_SERVER") or "").strip()
    candidates = []
    if override:
        candidates.append(override)
    candidates.append(str(_repo_root() / SCRCPY_SERVER_BUNDLED))
    candidates.extend(SCRCPY_SERVER_CANDIDATES)
    for raw in candidates:
        path = Path(raw)
        if path.is_file():
            return path
    return None


@dataclass(frozen=True)
class MobiledEndpoint:
    """后端代理连某个沙盒 mobiled 需要的一对值。"""

    container_id: str
    host_port: int
    #: 刚启动、token 文件还没写出来时为 None——代理照样能连，只是会被拒绝，
    #: 由自愈路径重试。
    token: str | None


class MobiledDormant(Exception):
    """容器存在但没在跑（空闲回收 / 手动停止）——手机隧道已休眠。"""


def forget_mobiled_token(container_id: str | None = None) -> None:
    """清掉记住的 token：传容器 ID 清一个，不传全清。"""
    if container_id is None:
        _mobiled_token_memo.clear()
    else:
        _mobiled_token_memo.pop(container_id, None)

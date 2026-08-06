"""Find out which process is listening on each sandbox port.

沙盒镜像里没有 ``ss`` 和 ``lsof``（``apt-packages.txt`` 只有 ``procps`` 和
``net-tools``），所以只用 ``/proc``：先从 ``/proc/net/tcp`` 拿到处于 LISTEN 状态的
socket inode，再扫 ``/proc/<pid>/fd`` 把 inode 反查成进程。容器以 root 运行，
这些路径全部可读。

反查不到属主的端口仍然会出现在结果里，只是没有进程信息——判断"端口上有没有人在
监听"不依赖反查是否成功。
"""

from __future__ import annotations

import json
import re
from collections.abc import Sequence
from dataclasses import dataclass

# 摘要只保留可执行文件名和位置参数，丢弃所有选项及其取值。
#
# 密钥几乎总是作为选项的值出现（`--requirepass <密码>`、
# `--IdentityProvider.token=<token>`、`--db-url postgres://user:pw@host/db`），
# 而且都在命令行靠前的位置——靠截断长度是拦不住的。位置参数一般是脚本名或
# 模块名，信息量够用又不带凭据。
_SUMMARY_ARG_LIMIT = 3
_SUMMARY_LENGTH_LIMIT = 80
# `-m` 的值是模块名，保留它才说得清跑的是什么（`python3 -m uvicorn`）。
_SAFE_VALUE_FLAGS = frozenset({"-m"})
# 摘要会原样拼进 system prompt，而进程 argv 来自不可信的项目代码。换行和反引号
# 能让它跳出 markdown 列表项、伪造出一行平台指令，所以一律压成空格。
_UNSAFE_SUMMARY_CHARS = re.compile(r"[\x00-\x1f\x7f`]")


@dataclass(frozen=True, slots=True)
class PortListener:
    """One listening port and, when it could be resolved, its owner process."""

    port: int
    pid: int
    command: str
    cwd: str


_PROBE_SCRIPT = '''
import json, os

inodes = {}
for name in ("/proc/net/tcp", "/proc/net/tcp6"):
    try:
        with open(name) as handle:
            lines = handle.read().splitlines()[1:]
    except OSError:
        continue
    for line in lines:
        fields = line.split()
        if len(fields) < 10 or fields[3] != "0A":
            continue
        _, sep, port_hex = fields[1].rpartition(":")
        if not sep:
            continue
        try:
            inodes[fields[9]] = int(port_hex, 16)
        except ValueError:
            continue

wanted = {}
for inode, port in inodes.items():
    wanted["socket:[" + inode + "]"] = port

found = {}
for entry in os.listdir("/proc"):
    if not entry.isdigit():
        continue
    fd_dir = "/proc/" + entry + "/fd"
    try:
        fds = os.listdir(fd_dir)
    except OSError:
        continue
    for fd in fds:
        try:
            target = os.readlink(fd_dir + "/" + fd)
        except OSError:
            continue
        port = wanted.get(target)
        if port is None or port in found:
            continue
        try:
            with open("/proc/" + entry + "/cmdline", "rb") as handle:
                argv = [
                    part.decode("utf-8", "replace")
                    for part in handle.read().split(b"\\0")
                    if part
                ]
        except OSError:
            argv = []
        try:
            cwd = os.readlink("/proc/" + entry + "/cwd")
        except OSError:
            cwd = ""
        found[port] = {"port": port, "pid": int(entry), "argv": argv, "cwd": cwd}

listeners = []
for port in sorted(set(inodes.values())):
    listeners.append(found.get(port, {"port": port, "pid": 0, "argv": [], "cwd": ""}))
print(json.dumps({"listeners": listeners}))
'''

# heredoc 用引号包住定界符，脚本内容原样送进 python3，不经过 shell 展开。
LISTENER_PROBE_COMMAND = (
    "python3 - <<'BLADE_LISTENER_PROBE'\n" + _PROBE_SCRIPT + "\nBLADE_LISTENER_PROBE\n"
)


def summarize_command(argv: Sequence[str]) -> str:
    """Shorten a command line to something safe to store and show."""
    parts = [str(part) for part in argv if str(part)]
    if not parts:
        return ""
    kept = [parts[0].rsplit("/", 1)[-1]]
    skip_value = False
    for part in parts[1:]:
        if len(kept) > _SUMMARY_ARG_LIMIT:
            break
        if skip_value:
            skip_value = False
            continue
        if part.startswith("-"):
            if part in _SAFE_VALUE_FLAGS:
                kept.append(part)
                continue
            # `--token=x` 自带取值，`--token x` 的值在下一个位置，两种都要丢掉。
            skip_value = "=" not in part
            continue
        kept.append(part)
    summary = _UNSAFE_SUMMARY_CHARS.sub(" ", " ".join(kept))
    summary = " ".join(summary.split())
    if len(summary) > _SUMMARY_LENGTH_LIMIT:
        summary = summary[: _SUMMARY_LENGTH_LIMIT - 1].rstrip() + "…"
    return summary


def parse_listener_probe(output: str) -> tuple[PortListener, ...] | None:
    """Read the probe's JSON line.

    None 表示读不出结果，空元组表示确实没有端口在监听。调用方必须区分这两者：
    把读失败当成"没有服务在监听"会让还在运行的服务被判定为已停止。
    """
    payload = None
    for line in output.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            candidate = json.loads(line)
        except ValueError:
            continue
        if isinstance(candidate, dict) and "listeners" in candidate:
            # 取最后一条而不是第一条：脚本的输出是最后打印的，而沙盒里的东西
            # （site 初始化、劫持的 python3）能在它之前抢先打印。
            payload = candidate
    if payload is None:
        return None
    listeners: list[PortListener] = []
    for item in payload.get("listeners") or ():
        if not isinstance(item, dict):
            continue
        try:
            port = int(item["port"])
            pid = int(item.get("pid") or 0)
        except (KeyError, TypeError, ValueError):
            continue
        argv = item.get("argv")
        listeners.append(
            PortListener(
                port=port,
                pid=pid,
                command=summarize_command(argv if isinstance(argv, list) else ()),
                cwd=_clean_cwd(item.get("cwd")),
            )
        )
    return tuple(listeners)


def _clean_cwd(raw: object) -> str:
    """目录被删掉后 readlink 会返回 `/path/to/app (deleted)`，去掉这个后缀。"""
    cwd = str(raw or "")
    suffix = " (deleted)"
    return cwd[: -len(suffix)] if cwd.endswith(suffix) else cwd

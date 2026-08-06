"""Decide which app a listening port belongs to, based on where it runs.

判据是监听进程的工作目录：它落在哪个应用的工作区里，端口就属于哪个应用。
这样端口归属不依赖智能体自报的名字，平台自己就能认出来。

项目和会话的 ``workspace_path`` 存的都是容器内绝对路径，和 ``/proc/<pid>/cwd``
读出来的是同一套路径，可以直接比较。
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from ..sandbox.listener_probe import PortListener


@dataclass(frozen=True, slots=True)
class PortScope:
    """One app that can own ports, and the directory its work happens in."""

    kind: str  # "project" | "session"
    id: str
    workspace: str


@dataclass(frozen=True, slots=True)
class PortObservation:
    """What the sandbox says about one listening port."""

    port: int
    command: str
    scope: PortScope | None


def _normalize(path: str) -> str:
    cleaned = str(path or "").strip()
    if not cleaned:
        return ""
    while len(cleaned) > 1 and cleaned.endswith("/"):
        cleaned = cleaned[:-1]
    if cleaned == "/":
        # 根目录会匹配上任何工作目录，等于让这个应用认领所有端口。
        return ""
    return cleaned


def _contains(workspace: str, cwd: str) -> bool:
    if not workspace or not cwd:
        return False
    if cwd == workspace:
        return True
    prefix = workspace if workspace.endswith("/") else workspace + "/"
    return cwd.startswith(prefix)


def observe_port_owners(
    listeners: Sequence[PortListener],
    scopes: Sequence[PortScope],
) -> tuple[PortObservation, ...]:
    """Match every listening port to the app whose workspace contains its cwd.

    工作目录落不到任何应用时（例如智能体在 /tmp 下起了个临时服务），scope 为 None
    ——调用方据此保留端口原有的归属，不做改写。

    工作区嵌套时取最长匹配，这样子目录里的服务不会被算到父项目头上。
    """
    candidates = [
        (scope, _normalize(scope.workspace))
        for scope in scopes
        if _normalize(scope.workspace)
    ]
    candidates.sort(key=lambda item: len(item[1]), reverse=True)
    observations: list[PortObservation] = []
    for listener in listeners:
        cwd = _normalize(listener.cwd)
        owner = next(
            (scope for scope, workspace in candidates if _contains(workspace, cwd)),
            None,
        )
        observations.append(
            PortObservation(
                port=listener.port,
                command=listener.command,
                scope=owner,
            )
        )
    return tuple(observations)

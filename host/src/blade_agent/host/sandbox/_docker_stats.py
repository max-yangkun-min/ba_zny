from __future__ import annotations

from collections.abc import Mapping
from threading import Lock


class DockerClientStats:
    def __init__(self) -> None:
        self._lock = Lock()
        self._counts: dict[str, int] = {}

    def record(self, operation: str, count: int = 1) -> None:
        with self._lock:
            self._counts[operation] = self._counts.get(operation, 0) + count

    def snapshot(self) -> dict[str, int]:
        with self._lock:
            return dict(sorted(self._counts.items()))

    def diff(self, previous: Mapping[str, int] | None) -> dict[str, int]:
        current = self.snapshot()
        if previous is None:
            return current
        delta: dict[str, int] = {}
        keys = set(current) | set(previous)
        for key in sorted(keys):
            value = current.get(key, 0) - previous.get(key, 0)
            if value:
                delta[key] = value
        return delta


_docker_client_stats = DockerClientStats()


def record_docker_client_call(operation: str, count: int = 1) -> None:
    _docker_client_stats.record(operation, count=count)


def get_docker_client_stats() -> dict[str, int]:
    return _docker_client_stats.snapshot()

from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
import time
from collections.abc import Mapping
from threading import Lock
from typing import Any


class DockerClientStats:
    def __init__(self) -> None:
        self._lock = Lock()
        self._counts: dict[str, int] = {}
        self._total_ms: dict[str, float] = {}

    def record(self, operation: str, count: int = 1, duration_ms: float | None = None) -> None:
        with self._lock:
            self._counts[operation] = self._counts.get(operation, 0) + count
            if duration_ms is not None:
                self._total_ms[operation] = self._total_ms.get(operation, 0.0) + duration_ms

    def snapshot(self) -> dict[str, dict[str, float | int]]:
        with self._lock:
            keys = sorted(set(self._counts) | set(self._total_ms))
            return {
                key: {
                    "count": self._counts.get(key, 0),
                    "total_ms": round(self._total_ms.get(key, 0.0), 3),
                }
                for key in keys
            }

    def diff(
        self,
        previous: Mapping[str, Mapping[str, float | int]] | None,
    ) -> dict[str, dict[str, float | int]]:
        current = self.snapshot()
        if previous is None:
            return current
        delta: dict[str, dict[str, float | int]] = {}
        keys = set(current) | set(previous)
        for key in sorted(keys):
            current_item = current.get(key, {})
            previous_item = previous.get(key, {})
            count_delta = int(current_item.get("count", 0)) - int(previous_item.get("count", 0))
            total_ms_delta = round(
                float(current_item.get("total_ms", 0.0)) - float(previous_item.get("total_ms", 0.0)),
                3,
            )
            if count_delta or total_ms_delta:
                delta[key] = {
                    "count": count_delta,
                    "total_ms": total_ms_delta,
                }
        return delta


_docker_client_stats = DockerClientStats()
_docker_operation_sources: ContextVar[dict[str, str]] = ContextVar(
    "docker_operation_sources",
    default={},
)


def record_docker_client_call(
    operation: str,
    count: int = 1,
    duration_ms: float | None = None,
) -> None:
    _docker_client_stats.record(operation, count=count, duration_ms=duration_ms)


def get_docker_client_stats() -> dict[str, dict[str, float | int]]:
    return _docker_client_stats.snapshot()


@contextmanager
def docker_operation_source(operation: str, source: str):
    current = dict(_docker_operation_sources.get())
    current[operation] = source
    token = _docker_operation_sources.set(current)
    try:
        yield
    finally:
        _docker_operation_sources.reset(token)


def timed_call(operation: str, fn: Any, /, *args: Any, **kwargs: Any) -> Any:
    started = time.perf_counter()
    try:
        return fn(*args, **kwargs)
    finally:
        duration_ms = (time.perf_counter() - started) * 1000.0
        record_docker_client_call(operation, duration_ms=duration_ms)
        source = _docker_operation_sources.get().get(operation)
        if source:
            record_docker_client_call(f"{operation}.{source}", duration_ms=duration_ms)


class _InstrumentedContainer:
    def __init__(self, inner: Any) -> None:
        self._inner = inner

    def __getattr__(self, name: str) -> Any:
        attr = getattr(self._inner, name)
        operation = {
            "get_archive": "containers.get_archive",
            "put_archive": "containers.put_archive",
            "reload": "containers.reload",
            "remove": "containers.remove",
            "start": "containers.start",
            "stop": "containers.stop",
        }.get(name)
        if operation is None or not callable(attr):
            return attr

        def _wrapped(*args: Any, **kwargs: Any) -> Any:
            return timed_call(operation, attr, *args, **kwargs)

        return _wrapped


class _InstrumentedContainersProxy:
    def __init__(self, inner: Any) -> None:
        self._inner = inner

    def run(self, *args: Any, **kwargs: Any) -> Any:
        return _InstrumentedContainer(timed_call("containers.run", self._inner.run, *args, **kwargs))

    def get(self, *args: Any, **kwargs: Any) -> Any:
        return _InstrumentedContainer(timed_call("containers.get", self._inner.get, *args, **kwargs))

    def list(self, *args: Any, **kwargs: Any) -> Any:
        items = timed_call("containers.list", self._inner.list, *args, **kwargs)
        return [_InstrumentedContainer(item) for item in items]

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


class _InstrumentedImagesProxy:
    def __init__(self, inner: Any) -> None:
        self._inner = inner

    def list(self, *args: Any, **kwargs: Any) -> Any:
        return timed_call("images.list", self._inner.list, *args, **kwargs)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


class InstrumentedDockerClient:
    def __init__(self, inner: Any) -> None:
        self._inner = inner
        self.containers = _InstrumentedContainersProxy(inner.containers)
        self.images = _InstrumentedImagesProxy(inner.images)

    def info(self, *args: Any, **kwargs: Any) -> Any:
        return timed_call("client.info", self._inner.info, *args, **kwargs)

    def close(self, *args: Any, **kwargs: Any) -> Any:
        return timed_call("client.close", self._inner.close, *args, **kwargs)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)


def instrument_docker_client(inner: Any) -> InstrumentedDockerClient:
    if isinstance(inner, InstrumentedDockerClient):
        return inner
    return InstrumentedDockerClient(inner)

"""Detached metadata reads shared only while assembling one runner response."""

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from functools import wraps
from threading import RLock
from typing import Any, ParamSpec, TypeVar

P = ParamSpec("P")
T = TypeVar("T")
_reads: ContextVar[tuple[dict[tuple[Any, ...], Any], Any] | None] = ContextVar("runner_reads", default=None)


@contextmanager
def runner_read_scope() -> Iterator[None]:
    """Create a fresh request snapshot; to_thread inherits this context.

    Only use around read-only assembly, after resource synchronization. Each
    store closes its transaction before returning a detached value. The lock
    prevents parallel Context loaders from querying the same key twice.
    """
    if _reads.get() is not None:
        yield
        return
    token = _reads.set(({}, RLock()))
    try:
        yield
    finally:
        _reads.reset(token)


@contextmanager
def without_runner_reads() -> Iterator[None]:
    """Keep request snapshots out of background work scheduled in this block."""
    token = _reads.set(None)
    try:
        yield
    finally:
        _reads.reset(token)


class _ReadOwner:
    """Keep the owner alive and compare by identity, including unhashable facades."""

    def __init__(self, value: Any) -> None:
        self.value = value

    def __hash__(self) -> int:
        return id(self.value)

    def __eq__(self, other: object) -> bool:
        return isinstance(other, _ReadOwner) and self.value is other.value


def runner_read(fn: Callable[P, T]) -> Callable[P, T]:
    """Reuse a store's single-session read inside an explicit runner scope."""
    @wraps(fn)
    def read(*args: P.args, **kwargs: P.kwargs) -> T:
        scope = _reads.get()
        if scope is None:
            return fn(*args, **kwargs)
        values, lock = scope
        key = (fn, _ReadOwner(args[0]), *args[1:], *sorted(kwargs.items()))
        if key in values:
            return values[key]
        with lock:
            if key not in values:
                values[key] = fn(*args, **kwargs)
            return values[key]
    return read

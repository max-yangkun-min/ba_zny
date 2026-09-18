"""Bounded, worker-local cache for completed operations analysis results."""
from collections import OrderedDict
from collections.abc import Callable
from threading import RLock
from time import monotonic
from typing import Any

TTL_SECONDS = 6 * 60 * 60
MAX_ENTRIES = 32


class OpsResultCache:
    def __init__(self) -> None:
        self._lock = RLock()
        self._entries: OrderedDict[tuple, tuple[float, Any]] = OrderedDict()
        self._revision: tuple | None = None

    def get(self, key: tuple, revision: Callable[[], tuple], compute: Callable[[], Any]) -> Any:
        # Sync FastAPI routes run in the thread pool. Serialize cold computations
        # within this worker, without blocking its asyncio event loop.
        with self._lock:
            current = revision()
            if current != self._revision:
                self._entries.clear()
                self._revision = current
            cached = self._entries.get(key)
            if cached is not None and monotonic() < cached[0]:
                self._entries.move_to_end(key)
                return cached[1]
            result = compute()  # Failed requests are never cached.
            self._entries[key] = (monotonic() + TTL_SECONDS, result)
            self._entries.move_to_end(key)
            while len(self._entries) > MAX_ENTRIES:
                self._entries.popitem(last=False)
            return result

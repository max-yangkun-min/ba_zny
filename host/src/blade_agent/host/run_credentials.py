"""Request-local credentials for runner platform queries, never session state."""

from contextlib import contextmanager
from contextvars import ContextVar
from collections.abc import Iterator

_registry_token: ContextVar[tuple[str, str | None] | None] = ContextVar("runner_registry_token", default=None)


def run_registry_token(session_id: str) -> tuple[bool, str | None]:
    value = _registry_token.get()
    if value is None:
        return False, None
    # A runner request is scoped even if another session is accidentally queried:
    # never fall through to connection-worker credentials across that boundary.
    return True, value[1] if value[0] == session_id else None


@contextmanager
def scoped_run_registry_token(session_id: str, token: str | None) -> Iterator[None]:
    reset = _registry_token.set((session_id, token))
    try:
        yield
    finally:
        _registry_token.reset(reset)

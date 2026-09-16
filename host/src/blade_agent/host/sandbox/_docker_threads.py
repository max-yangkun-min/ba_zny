"""Dedicated thread pool for blocking Docker API calls.

The Docker SDK is synchronous, so every API call has to leave the event loop.
Until this module existed they all left it through :func:`asyncio.to_thread`,
which runs on the loop's **default** executor -- and that executor is sized
``min(32, cpu_count + 4)``: eight threads on a four-core container.

That pool is not private to the sandbox. The chat hot path offloads its own
synchronous work to it as well (history JSONL parsing, projection building,
prompt assembly). Sharing it meant sandbox startup and chat streaming competed
for the same eight slots, and sandbox startup wins by sheer count: bringing one
session's container up issues on the order of fifteen blocking Docker calls,
so thirty-two sessions starting at once queue several hundred work items ahead
of every chat turn in the process.

The failure that produces is silent and easy to misread. Requests create their
session, then sit; no error, no timeout, and CPU stays low because nothing is
computing -- everything is waiting for a thread. The pressure test recorded
exactly that shape at 128 concurrent sessions: ``session_created_ratio 1.00``
with ``events_nonzero_ratio 0.00`` at ``cpu_mean_pct 5.86``, which reads like
"CPU is idle, we have headroom" and is really "the thread pool is full".
Adding cores does not help, which is why raising ``cpu_cores`` in that run
changed nothing.

So Docker gets its own pool. The invariant, pinned by
``tests/test_docker_thread_pool.py``: **no Docker API call runs on the default
executor.** Inside this package, call :func:`docker_to_thread` rather than
``asyncio.to_thread`` whenever the callable talks to the Docker daemon. Work
that does not -- local subprocesses in ``local.py``, filesystem grep in
``sandbox.py`` -- stays where it is; it is not what starved the loop, and
moving it would only make this pool's sizing meaningless.
"""

from __future__ import annotations

import asyncio
import contextvars
import functools
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, TypeVar

_T = TypeVar("_T")

#: Threads reserved for blocking Docker API calls.
#:
#: Sized for waiting, not for computing: these threads hold no GIL while the
#: Docker daemon answers, so the useful bound is how many requests dockerd
#: should be asked to handle at once, not how many cores exist. Sixty-four
#: covers the container-startup bursts the pressure test drives while staying
#: far below the point where dockerd itself becomes the queue.
#:
#: ``_docker_client`` passes this same number as the SDK's ``max_pool_size``.
#: The two must stay equal: a larger pool here would only queue on urllib3
#: connections instead, which is the same stall one layer down.
DOCKER_API_MAX_WORKERS = 64

_DOCKER_API_EXECUTOR = ThreadPoolExecutor(
    max_workers=DOCKER_API_MAX_WORKERS,
    thread_name_prefix="blade-docker-api",
)


#: Threads for blocking HTTP to the daemons running *inside* a sandbox --
#: appmirrord's health probe and session-token registration, and the browser
#: auth resolver that piggybacks on it.
#:
#: These do not belong on either of the other two pools, and the reason is the
#: failure case rather than the happy one. Each call carries a 2-second timeout,
#: and they run just before a tool command executes, so an appmirrord that is
#: down turns them into the longest waits in the system at the highest
#: frequency. On the default executor they would starve the chat hot path --
#: the very thing this module exists to prevent. On the Docker pool they would
#: starve container execution, including the Docker-driven recovery that would
#: have brought appmirrord back.
#:
#: Smaller than the Docker pool on purpose: there is one appmirrord per user
#: container and nothing here fans out, so this only needs to cover concurrent
#: users, and a tighter bound keeps a wedged daemon from parking threads.
SANDBOX_HTTP_MAX_WORKERS = 32

_SANDBOX_HTTP_EXECUTOR = ThreadPoolExecutor(
    max_workers=SANDBOX_HTTP_MAX_WORKERS,
    thread_name_prefix="blade-sandbox-http",
)


async def _run_on(
    executor: ThreadPoolExecutor, func: Callable[..., _T], args: Any, kwargs: Any
) -> _T:
    loop = asyncio.get_running_loop()
    context = contextvars.copy_context()
    call = functools.partial(context.run, func, *args, **kwargs)
    return await loop.run_in_executor(executor, call)


async def docker_to_thread(
    func: Callable[..., _T], /, *args: Any, **kwargs: Any
) -> _T:
    """Run a blocking Docker call on the Docker pool.

    Drop-in for :func:`asyncio.to_thread` -- same signature, same context
    propagation, only the executor differs.
    """
    return await _run_on(_DOCKER_API_EXECUTOR, func, args, kwargs)


async def sandbox_http_to_thread(
    func: Callable[..., _T], /, *args: Any, **kwargs: Any
) -> _T:
    """Run a blocking call to an in-sandbox daemon on its own pool."""
    return await _run_on(_SANDBOX_HTTP_EXECUTOR, func, args, kwargs)

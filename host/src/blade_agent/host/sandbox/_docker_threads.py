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

So Docker gets its own pool, and the rest of the layer's blocking work gets a
second one. The invariant, pinned by ``tests/test_docker_thread_pool.py``:

    **Docker API calls on the Docker pool, every other blocking call in this
    layer on the support pool, nothing left on the default executor.**

The rule reads as one sentence on purpose. An earlier version said only "no
``asyncio.to_thread`` in these modules", which is both too strict and too
loose: it pushed a 2 GiB background-log read onto the Docker pool to satisfy
the letter of it, while saying nothing about the HTTP calls that a blanket
search-and-replace had swept in. Three review rounds landed on that gap.

Two modules stay out of scope: ``local.py`` runs local subprocesses and
``sandbox.py`` greps the filesystem, neither through Docker and neither on the
path that starved the loop. Moving them would only make these pools' sizing
meaningless.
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


#: Threads for the sandbox layer's blocking work that is *not* a Docker API
#: call: appmirrord's health probe and session-token registration (2-second
#: HTTP timeouts, run just before every tool command), the browser auth
#: resolver that piggybacks on it, the platform IO-policy read (a synchronous
#: ``UserDB`` query), and background-log reads (host files that may reach the
#: container's 2 GiB budget).
#:
#: One pool rather than one per kind, because they share the property that
#: matters: each can block on something outside this process, and neither of
#: the other two pools may absorb that. The default executor is the chat hot
#: path -- roughly eight threads on a four-core deployment, shared with history
#: parsing, projection building and prompt assembly. The Docker pool is what
#: starts containers and runs commands, including the recovery that would bring
#: a wedged daemon back.
#:
#: That gives the layer a rule with no third case: **Docker API calls on the
#: Docker pool, every other blocking call here on this one, nothing left on the
#: default executor.** ``tests/test_docker_thread_pool.py`` pins it.
#:
#: Smaller than the Docker pool on purpose: nothing here fans out per container,
#: so it only needs to cover concurrent users, and a tighter bound keeps a
#: wedged dependency from parking threads.
SANDBOX_SUPPORT_MAX_WORKERS = 32

_SANDBOX_SUPPORT_EXECUTOR = ThreadPoolExecutor(
    max_workers=SANDBOX_SUPPORT_MAX_WORKERS,
    thread_name_prefix="blade-sandbox-support",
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


async def sandbox_support_to_thread(
    func: Callable[..., _T], /, *args: Any, **kwargs: Any
) -> _T:
    """Run the sandbox layer's non-Docker blocking work on its own pool."""
    return await _run_on(_SANDBOX_SUPPORT_EXECUTOR, func, args, kwargs)

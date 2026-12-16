"""Business Socket.IO adapter. Go owns connections; Python owns handlers."""

from __future__ import annotations

import asyncio
import base64
from contextlib import AbstractAsyncContextManager, nullcontext
import inspect
import json
import logging
import time
import uuid
from weakref import WeakValueDictionary
from typing import Any

from blade_agent.host.sessions.anonymous import anonymous_session_id

from fastapi import APIRouter, Depends, HTTPException, Request
from starlette.requests import ClientDisconnect

from .internal_http import internal_async_client
from .service_auth import require_service_auth, _load_or_create_key
from .session_access import SessionAccessHost

PREFIX = "blade:socket:"
STREAM = PREFIX + "out"
TAIL = PREFIX + "tail"
LEASE_SECONDS = 30
log = logging.getLogger(__name__)
# Keep identical to socketiogateway/business.go::appendBusinessRecord. This
# cache is disposable; prev/tail detects gaps without replaying side effects.
_RELAY_MAX_BYTES = 64 << 20
_RELAY_MAX_RECORDS = 4096
_RELAY_IDLE_SECONDS = 60
_APPEND = """
local prev = redis.call('GET', KEYS[2]) or '0-0'
local last = redis.call('ZREVRANGE', KEYS[3], 0, 0, 'WITHSCORES')
local offset = 0
if #last == 0 then
    redis.call('XTRIM', KEYS[1], 'MAXLEN', '=', 0)
else
    offset = tonumber(last[2])
end
local id = redis.call('XADD', KEYS[1], 'MAXLEN', ARGV[2], '*', 'prev', prev, 'record', ARGV[4])
offset = offset + string.len(ARGV[4]) + 256
redis.call('ZADD', KEYS[3], offset, id)
redis.call('ZREMRANGEBYRANK', KEYS[3], 0, -tonumber(ARGV[2]) - 1)
local first = redis.call('ZRANGEBYSCORE', KEYS[3], offset - tonumber(ARGV[1]), '+inf', 'WITHSCORES', 'LIMIT', 0, 1)
redis.call('XTRIM', KEYS[1], 'MINID', '=', first[1])
redis.call('ZREMRANGEBYSCORE', KEYS[3], '-inf', '(' .. first[2])
redis.call('SET', KEYS[2], id)
redis.call('EXPIRE', KEYS[1], ARGV[3])
redis.call('EXPIRE', KEYS[3], ARGV[3])
return id
"""


# Check the lease and register this worker in one Redis operation, so a worker
# cannot recreate its registration after the gateway has released the sid.
_BIND_WORKER = """
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local identity = cjson.decode(raw)
if identity.instance ~= ARGV[1] or identity.user_id ~= ARGV[2] then return 0 end
if redis.call('SCARD', KEYS[2]) > 0 and redis.call('SISMEMBER', KEYS[2], ARGV[3]) == 0 then
    return 0
end
redis.call('SADD', KEYS[2], ARGV[3])
redis.call('EXPIRE', KEYS[2], ARGV[4])
return 1
"""


def encode(value: Any, attachments: list[str] | None = None) -> dict[str, Any]:
    """Keep attachment indices separate from arbitrary user dictionaries."""
    buffers: list[str] = [] if attachments is None else attachments

    def walk(item: Any) -> Any:
        if isinstance(item, bytes):
            index = len(buffers)
            buffers.append(base64.b64encode(item).decode())
            return ["bytes", index]
        if isinstance(item, (tuple, list)):
            return ["list", [walk(x) for x in item]]
        if isinstance(item, dict):
            return ["dict", [[k, walk(v)] for k, v in item.items()]]
        return ["value", item]

    return {"value": walk(value), "attachments": buffers}


def decode(value: dict[str, Any]) -> Any:
    buffers = value.get("attachments", [])

    def walk(node: list[Any]) -> Any:
        kind, item = node
        if kind == "bytes":
            return base64.b64decode(buffers[item], validate=True)
        if kind == "list":
            return [walk(x) for x in item]
        if kind == "dict":
            return {k: walk(v) for k, v in item}
        if kind == "value":
            return item
        raise ValueError("unknown socket attachment kind")

    return walk(value["value"])


class BusinessSocket:
    def __init__(self) -> None:
        self.handlers: dict[str, dict[str, Any]] = {"/": {}}
        self.sessions: dict[str, dict[str, Any]] = {}
        self.callbacks: dict[str, tuple[str, Any]] = {}
        self.jobs: dict[str, tuple[str, asyncio.Task[Any]]] = {}
        self.calls: dict[asyncio.Task[Any], str] = {}
        self.closing: set[str] = set()
        self.binding_locks: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()
        self.subscription_publications: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()
        self.generation = uuid.uuid4().hex
        self.client = internal_async_client(timeout=30)
        self.key: str = ""
        self.worker = ""
        self.stopping = False
        self.reaper: asyncio.Task[None] | None = None

    @property
    def redis(self):
        from .deps import get_runner_redis

        return get_runner_redis()

    async def start(self) -> None:
        from .session_service_routes import current_service_url_from_env
        import os

        self.key = (await asyncio.to_thread(_load_or_create_key)).hex()
        self.worker = (
            current_service_url_from_env()
            or "http://127.0.0.1:"
            + os.environ.get("BLADE_AGENT_INTERNAL_PORT", "18020")
        )
        self.reaper = asyncio.create_task(self._reap())

    def on(self, event: str, handler=None, namespace=None):
        if namespace not in (None, "/"):
            raise ValueError("unsupported namespace")

        def register(fn):
            self.handlers["/"][event] = fn
            return fn

        return register(handler) if handler else register

    def event(self, fn):
        return self.on(fn.__name__, fn)

    async def get_session(self, sid: str, namespace=None) -> dict[str, Any]:
        self._namespace(namespace)
        if sid in self.sessions:
            return self.sessions[sid]
        record = await self.redis.get(PREFIX + "sid:" + sid)
        if not record:
            raise KeyError(sid)
        return {"user_id": json.loads(record)["user_id"]}

    async def append(self, record: dict[str, Any]):
        return await self.redis.eval(
            _APPEND, 3, STREAM, TAIL, STREAM + ":retention",
            _RELAY_MAX_BYTES, _RELAY_MAX_RECORDS, _RELAY_IDLE_SECONDS,
            json.dumps(record, separators=(",", ":")),
        )

    @staticmethod
    def _namespace(namespace):
        if namespace not in (None, "/"):
            raise ValueError("unsupported namespace")

    async def control(self, op: str, sid: str | None = None, **fields) -> Any:
        request_id = uuid.uuid4().hex
        key = PREFIX + "reply:" + request_id
        target = fields.pop("instance", None)
        publication: AbstractAsyncContextManager = nullcontext()
        if sid and op in ("runner_subscribe", "runner_subscribe_batch", "runner_unsubscribe"):
            # Keep relay order across concurrent requests for this connection.
            # Release the lock before waiting for installation or the reply.
            publication = self.subscription_publications.setdefault(sid, asyncio.Lock())
        published = False
        started = time.monotonic()
        waiting = None
        outcome = "error"
        try:
            async with publication:
                if sid:
                    record = await self.redis.get(PREFIX + "sid:" + sid)
                    if not record:
                        if op in ("leave", "connected", "disconnect"):
                            return False
                        raise KeyError(sid)
                    target = json.loads(record)["instance"]
                if not target:
                    raise ValueError("missing gateway instance")
                published = True
                await self.append(
                    {
                        "op": op,
                        "sid": sid,
                        "instance": target,
                        "request_id": request_id,
                        **fields,
                    }
                )
            waiting = time.monotonic()
            result = await self.redis.blpop(key, timeout=5)
            if result is None:
                raise TimeoutError("socket control temporarily unavailable")
            reply = json.loads(result[1])
            if not reply["ok"]:
                raise RuntimeError("socket control temporarily unavailable")
            outcome = "ok"
            return reply.get("data")
        finally:
            if op in ("runner_subscribe", "runner_subscribe_batch"):
                now = time.monotonic()
                log.info("sdk_control op=%s result=%s publish_ms=%.1f reply_ms=%.1f",
                         op, outcome, ((waiting or now) - started) * 1000,
                         (now - waiting) * 1000 if waiting is not None else 0)
            if published:
                await self.redis.delete(key)

    async def subscribe_status_batch(self, sid: str, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        results = await self.control("runner_subscribe_batch", sid, subscriptions=items)
        if not isinstance(results, list) or len(results) != len(items):
            raise ValueError("invalid batch subscription reply")
        return [result if isinstance(result, dict) else {} for result in results]

    async def enter_room(self, sid, room, namespace=None):
        self._namespace(namespace)
        await self.control("join", sid, room=room)

    async def leave_room(self, sid, room, namespace=None):
        self._namespace(namespace)
        await self.control("leave", sid, room=room)

    async def rooms(self, sid, namespace=None) -> list[str]:
        self._namespace(namespace)
        return await self.control("rooms", sid)

    async def is_connected(self, sid, namespace=None):
        self._namespace(namespace)
        return bool(await self.control("connected", sid))

    async def evict_user(self, room: str, user_id: str, room_id: str) -> None:
        await self.append({"op": "evict", "room": room, "user_id": user_id,
                           "args": encode([{"room_id": room_id}])})
        await self._all_gateways("barrier")

    async def participants(self, room) -> list[dict[str, str]]:
        return [member for reply in await self._all_gateways("participants", room=room)
                for member in reply]

    async def _all_gateways(self, op: str, **fields) -> list[Any]:
        instances = []
        async for key in self.redis.scan_iter(match=PREFIX + "instance:*"):
            instances.append((key.decode() if isinstance(key, bytes) else key).split(":")[-1])
        replies = await asyncio.gather(
            *(self.control(op, instance=i, **fields) for i in instances),
            return_exceptions=True,
        )
        completed = []
        for instance, result in zip(instances, replies, strict=True):
            if isinstance(result, BaseException):
                if await self.redis.exists(PREFIX + "instance:" + instance):
                    raise RuntimeError("socket control temporarily unavailable") from result
            else:
                completed.append(result)
        return completed

    async def disconnect(self, sid, namespace=None):
        self._namespace(namespace)
        await self.control("disconnect", sid)

    async def emit(
        self,
        event,
        data=None,
        to=None,
        room=None,
        skip_sid=None,
        namespace=None,
        callback=None,
        **kwargs,
    ):
        self._namespace(namespace)
        if kwargs.keys() - {"ignore_queue"}:
            raise ValueError("unsupported emit options")
        args = (
            list(data) if isinstance(data, tuple) else ([] if data is None else [data])
        )
        target = to if to is not None else room
        correlation = uuid.uuid4().hex if callback else None
        if callback:
            if not isinstance(target, str):
                raise ValueError("callback requires one sid")
            assert correlation is not None
            assert isinstance(target, str)
            self.callbacks[correlation] = (target, callback)
            asyncio.get_running_loop().call_later(
                30, self.callbacks.pop, correlation, None
            )
        await self.append(
            {
                "op": "emit",
                "event": event,
                "args": encode(args),
                "to": target,
                "skip_sid": skip_sid,
                "correlation": correlation,
                "worker": self.worker,
            }
        )

    async def request(
        self, worker: str, operation: str, body: dict[str, Any], timeout: float = 30
    ):
        response = await self.client.post(
            worker + "/api/internal/socket/" + operation,
            json=body,
            headers={"Authorization": "Bearer " + self.key},
            timeout=timeout,
        )
        response.raise_for_status()
        return response.json()

    async def ensure_session(self, body: dict[str, Any]) -> None:
        sid = body["sid"]
        identity = body.get("identity")
        if identity is None:
            if (
                body.get("generation") != self.generation
                or sid not in self.sessions
                or sid in self.closing
            ):
                raise HTTPException(409, "Connection is recovering")
            return

        async with self.binding_locks.setdefault(sid, asyncio.Lock()):
            instance, user_id = identity["instance"], identity["user_id"]
            existing = self.sessions.get(sid)
            if existing is not None and (
                existing["instance"] != instance or existing["user_id"] != user_id
            ):
                raise HTTPException(409, "Connection identity changed")

            access_host = identity.get("access_host")
            session = existing if existing is not None else {
                "instance": instance,
                "user_id": user_id,
                "username": identity["username"],
                "access_host": SessionAccessHost(**access_host) if access_host else None,
                "auth_token": None if anonymous_session_id(user_id) else identity.get("auth_token"),
            }
            bound = await self.redis.eval(
                _BIND_WORKER, 2, PREFIX + "sid:" + sid, PREFIX + "workers:" + sid,
                instance, user_id, self.worker, LEASE_SECONDS,
            )
            if not bound:
                raise HTTPException(409, "Connection is recovering")
            self.sessions[sid] = session

    async def invoke(self, body: dict[str, Any]):
        sid, event = body["sid"], body["event"]
        fn = self.handlers["/"].get(event)
        if fn is None:
            raise HTTPException(400, "Unknown socket event")
        if sid not in self.sessions or sid in self.closing:
            raise HTTPException(409, "Connection is recovering")
        args = decode(body.get("args", encode([])))
        value = await fn(sid, *args)
        return (
            list(value)
            if isinstance(value, tuple)
            else ([] if value is None else [value])
        )

    async def cleanup(self, sid: str):
        async with self.binding_locks.setdefault(sid, asyncio.Lock()):
            if sid not in self.sessions:
                return
            self.closing.add(sid)
            for task, owner in list(self.calls.items()):
                if owner == sid:
                    task.cancel()
            for owner, task in list(self.jobs.values()):
                if owner == sid and not task.done():
                    task.cancel()
            try:
                await self.handlers["/"]["disconnect"](sid)
            finally:
                self.sessions.pop(sid, None)
                self.closing.discard(sid)
                for key, (owner, _) in list(self.callbacks.items()):
                    if owner == sid:
                        self.callbacks.pop(key, None)

    async def _reap(self):
        while True:
            await asyncio.sleep(5)
            try:
                for sid in list(self.sessions):
                    if not await self.redis.exists(PREFIX + "sid:" + sid):
                        await self.cleanup(sid)
            except Exception:
                log.warning("socket lease cleanup failed", exc_info=True)

    async def close(self):
        self.stopping = True
        if self.reaper:
            self.reaper.cancel()
            await asyncio.gather(self.reaper, return_exceptions=True)
        pending = [task for _, task in self.jobs.values() if not task.done()]
        if pending:
            await asyncio.wait(pending, timeout=30)
        await asyncio.gather(
            *(self.cleanup(sid) for sid in list(self.sessions)), return_exceptions=True
        )
        await self.client.aclose()

    def router(self):
        router = APIRouter(
            include_in_schema=False,
            prefix="/api/internal/socket",
            dependencies=[Depends(require_service_auth)],
        )

        @router.post("/begin")
        async def begin(request: Request):
            body = await request.json()
            request_id = body["request_id"]
            if self.stopping and request_id not in self.jobs:
                raise HTTPException(503, "暂时不可用")
            await self.ensure_session(body)
            if request_id in self.jobs:
                return {"generation": self.generation}
            if self.stopping or len(self.jobs) >= 512:
                raise HTTPException(503, "暂时不可用")

            async def run():
                start = time.monotonic()
                outcome = "error"
                try:
                    async with asyncio.timeout(min(30, float(body.get("budget", 30)))):
                        value = await self.invoke(body)
                        outcome = "returned"
                        return value
                except TimeoutError:
                    outcome = "timeout"
                    raise
                finally:
                    if body["event"] in ("session:subscribe", "session:subscribe_batch"):
                        log.info("sdk_handler event=%s result=%s duration_ms=%.1f",
                                 body["event"], outcome, (time.monotonic() - start) * 1000)

            task = asyncio.create_task(run())
            task.add_done_callback(
                lambda done: None if done.cancelled() else done.exception()
            )
            self.jobs[request_id] = (body["sid"], task)
            await asyncio.sleep(0)

            def expire():
                entry = self.jobs.pop(request_id, None)
                if entry and not entry[1].done():
                    entry[1].cancel()

            asyncio.get_running_loop().call_later(35, expire)
            return {"generation": self.generation}

        @router.post("/result")
        async def result(request: Request):
            request_id = (await request.json())["request_id"]
            entry = self.jobs.get(request_id)
            if entry is None:
                raise HTTPException(409, "Operation result unavailable")
            try:
                return encode(await asyncio.shield(entry[1]))
            except (TimeoutError, asyncio.CancelledError):
                raise HTTPException(503, "结果暂时无法确认，请查看当前状态") from None
            finally:
                if entry[1].done():
                    self.jobs.pop(request_id, None)

        @router.post("/call")
        async def call(request: Request):
            body = await request.json()
            sid = body["sid"]
            if body["event"] == "disconnect":
                await self.cleanup(sid)
                return {"generation": self.generation}
            if self.stopping:
                raise HTTPException(503, "暂时不可用")
            await self.ensure_session(body)
            task = asyncio.current_task()
            assert task is not None
            self.calls[task] = sid
            try:
                return {"generation": self.generation, "result": encode(await self.invoke(body))}
            finally:
                self.calls.pop(task, None)

        @router.post("/heartbeat")
        async def heartbeat(request: Request):
            try:
                sids = (await request.json())["sids"]
            except ClientDisconnect:
                raise HTTPException(499, "Heartbeat caller disconnected") from None
            return {
                "generation": self.generation,
                "missing": [sid for sid in sids if sid not in self.sessions or sid in self.closing],
            }

        @router.post("/ack")
        async def ack(request: Request):
            body = await request.json()
            entry = self.callbacks.pop(body["correlation"], None)
            if entry:
                result = entry[1](*decode(body["args"]))
                if inspect.isawaitable(result):
                    await result
            return {"ok": True}

        return router

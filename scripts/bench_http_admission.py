"""Offline B2 capacity comparison; synthetic verifier, real SDK and SQLite."""

from __future__ import annotations

import asyncio
import json
import tempfile
import time
from pathlib import Path

import httpx
from blade_auth_client import AuthConfig, BladeAuth
from fastapi import Depends, FastAPI, Request

from blade_agent.server import auth_setup, deps
from blade_agent.server.auth import UserDB
from blade_agent.server.http_admission import (
    HTTPAdmission,
    HTTPBudgets,
    Limits,
    overload_response,
)


class Verifier:
    """Offline verifier: records concurrency without touching a real IdP."""

    def __init__(self, delay: float) -> None:
        self.delay = delay
        self.calls = 0
        self.active = 0
        self.peak = 0
        self.started = asyncio.Event()
        self.release: asyncio.Event | None = None

    async def verify(self, token: str) -> dict:
        self.calls += 1
        self.active += 1
        self.peak = max(self.peak, self.active)
        self.started.set()
        try:
            if self.release is not None:
                await self.release.wait()
            else:
                await asyncio.sleep(self.delay)
            return {"sub": token, "name": token, "preferred_username": token}
        finally:
            self.active -= 1


async def allow_license(*args) -> None:
    pass


async def sample(
    total: int,
    per_user: int,
    subjects: list[str],
    profile: str,
    group: str = "ordinary",
) -> dict:
    with tempfile.TemporaryDirectory() as directory:
        db = UserDB(Path(directory) / "users.db")
        auth = BladeAuth(
            AuthConfig(
                oauth={
                    "client_id": "offline-benchmark",
                    "client_secret": "offline-fixture",
                    "internal_endpoint": "http://unused.invalid",
                    "mock": True,
                    "mock_users": [
                        {"sub": "offline-user", "preferred_username": "offline-user"}
                    ],
                }
            ),
            provisioner=auth_setup.BladeAgentProvisioner(db),
        )
        verifier = Verifier(0.020)
        auth._verifier = verifier
        auth_setup._auth = auth
        auth_setup.enforce_license = allow_license
        limits = {
            "ordinary": Limits(64, 20),
            "control": Limits(8, 2),
            "transport": Limits(64, None),
        }
        limits[group] = Limits(total, None if group == "transport" else per_user)
        pools = HTTPBudgets(limits)
        app = FastAPI()
        release = asyncio.Event()
        entered = 0

        @app.get("/api/work")
        async def work(
            request: Request, user_id: str = Depends(deps.get_current_user_id)
        ):
            nonlocal entered
            if request.query_params.get("hold") == "1":
                entered += 1
                await release.wait()
            return {"user_id": user_id}

        @app.post("/api/sessions/{session_id}/stop")
        async def stop(
            request: Request, user_id: str = Depends(deps.get_current_user_id)
        ):
            return await work(request, user_id)

        @app.get("/socket.io/")
        async def polling(request: Request):
            return await work(request, "transport")

        gate = HTTPAdmission(app, budgets=pools, rejection_app=overload_response())
        gate = HTTPAdmission(
            gate, budgets=pools, rejection_app=overload_response(), socketio_only=True
        )
        method, path = {
            "ordinary": ("GET", "/api/work"),
            "control": ("POST", "/api/sessions/test/stop"),
            "transport": ("GET", "/socket.io/"),
        }[group]
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=gate), base_url="http://test"
        ) as client:
            tasks = [
                asyncio.create_task(
                    client.request(
                        method,
                        path + "?hold=1",
                        headers={"Authorization": f"Bearer {subject}"},
                    )
                )
                for subject in subjects
            ]
            try:
                async with asyncio.timeout(5):
                    while sum(task.done() for task in tasks) + entered < len(tasks):
                        await asyncio.sleep(0)
                rejected = [task.result().status_code for task in tasks if task.done()]
                assert all(status == 429 for status in rejected), rejected
                auth_calls = verifier.calls
                before = time.perf_counter()
                other = await client.get(
                    "/api/work", headers={"Authorization": "Bearer normal-observer"}
                )
                other_ms = (time.perf_counter() - before) * 1000
                stop_response = await client.post(
                    "/api/sessions/test/stop",
                    headers={"Authorization": f"Bearer {subjects[0]}"},
                )
            finally:
                for task in tasks:
                    if not task.done():
                        task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
                release.set()
            assert not pools.users and not any(pools.active.values())
            recovered = await client.request(
                method, path, headers={"Authorization": f"Bearer {subjects[0]}"}
            )
            pools.flush_rejections()
            return {
                "profile": profile,
                "global": total,
                "per_user": per_user,
                "accepted": entered,
                "rejected": len(rejected),
                "auth_calls": auth_calls,
                "other_status": other.status_code,
                "other_ms": round(other_ms, 2),
                "stop_status": stop_response.status_code,
                "recovery_status": recovered.status_code,
                "remaining_user_entries": len(pools.users),
            }


async def main() -> None:
    for limit in (5, 10, 20, 40):
        print(
            json.dumps(await sample(64, limit, ["cold-user"] * 20, "cold-login")),
            flush=True,
        )
    for total in (40, 64, 80):
        subjects = [f"cold-{user}" for user in range(3) for _ in range(20)]
        print(json.dumps(await sample(total, 20, subjects, "three-users")), flush=True)
    print(
        json.dumps(await sample(64, 20, ["flood"] * 200, "single-user-flood")),
        flush=True,
    )
    for limit in (1, 2, 4):
        print(
            json.dumps(
                await sample(8, limit, ["operator"] * 2, "control-user", "control")
            ),
            flush=True,
        )
    for total in (4, 8, 16):
        subjects = [f"operator-{user}" for user in range(4) for _ in range(2)]
        print(
            json.dumps(await sample(total, 2, subjects, "control-burst", "control")),
            flush=True,
        )
    for total in (32, 64, 128):
        print(
            json.dumps(
                await sample(total, 0, ["transport"] * 64, "polling-http", "transport")
            ),
            flush=True,
        )


if __name__ == "__main__":
    asyncio.run(main())

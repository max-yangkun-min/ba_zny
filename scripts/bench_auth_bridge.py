"""Offline whoami admission experiment; synthetic verifier, real SDK and SQLite.

Run from the repository root:
  PYTHONPATH=core/src:host/src:server/src uv run python scripts/bench_auth_bridge.py
No production credentials, network or existing database are used.
"""

from __future__ import annotations

import asyncio
import json
import statistics
import tempfile
import time
from pathlib import Path

import httpx
from blade_auth_client import AuthConfig, BladeAuth
from fastapi import FastAPI

from blade_agent.server import auth_setup
from blade_agent.server.auth import UserDB
from blade_agent.server.auth_bridge_admission import AuthBridgeAdmission
from blade_agent.server.routes.internal_auth import router


class Verifier:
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


async def sample(capacity: int) -> dict:
    with tempfile.TemporaryDirectory() as directory:
        user_db = UserDB(Path(directory) / "users.db")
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
            provisioner=auth_setup.BladeAgentProvisioner(user_db),
        )
        verifier = Verifier(0.020)
        auth._verifier = verifier
        auth_setup._auth = auth
        auth_setup.enforce_license = allow_license
        app = FastAPI()
        app.include_router(router)
        gate = AuthBridgeAdmission(app, capacity=capacity)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=gate), base_url="http://test"
        ) as client:

            async def request(subject: str) -> tuple[int, float]:
                started = time.perf_counter()
                response = await client.get(
                    "/api/internal/whoami",
                    headers={"Authorization": f"Bearer {subject}"},
                )
                return response.status_code, (time.perf_counter() - started) * 1000

            # One previously unseen user, twenty simultaneous first-page identity
            # requests. This is an offline burst model, not a captured browser trace.
            cold = await asyncio.gather(*(request("cold-user") for _ in range(20)))
            good = [elapsed for status, elapsed in cold if status == 200]
            cold_result = {
                "accepted": len(good),
                "rejected": sum(status == 429 for status, _ in cold),
                "p95_ms": round(sorted(good)[max(0, int(len(good) * 0.95) - 1)], 2),
                "users_created": len(user_db.list_user_ids()),
            }
            # Hold the verifier so arrival speed or machine load cannot hide
            # unbounded admission. Cancel admitted requests, then prove reuse.
            verifier.calls = verifier.peak = 0
            verifier.release = asyncio.Event()
            verifier.started.clear()
            tasks = [asyncio.create_task(request(f"burst-{i}")) for i in range(128)]
            await verifier.started.wait()
            # Let every request either enter the verifier or receive 429.
            async with asyncio.timeout(5):
                while sum(task.done() for task in tasks) < 128 - capacity:
                    await asyncio.sleep(0)
            rejected = [task.result()[1] for task in tasks if task.done()]
            active_before_cancel = verifier.active
            for task in tasks:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            verifier.release.set()
            recovered, _ = await request("recovered-user")
            return {
                "capacity": capacity,
                "cold_login": cold_result,
                "slow_burst": {
                    "peak_verifications": active_before_cancel,
                    "rejected": len(rejected),
                    "reject_mean_ms": round(statistics.mean(rejected), 2),
                    "in_flight_after_cancel": gate._in_flight,
                    "recovery_status": recovered,
                },
            }


async def main() -> None:
    for capacity in (5, 10, 20, 40):
        print(json.dumps(await sample(capacity)), flush=True)


if __name__ == "__main__":
    asyncio.run(main())

"""Real Go observation writer shared by Python consumer tests."""
from __future__ import annotations

import asyncio
import json
import os
import subprocess
from dataclasses import asdict
from pathlib import Path

import httpx
import pytest
import sqlalchemy as sa

from blade_agent.host.db_models import SessionRow
from blade_agent.host.sessions.payload_log_store import PayloadLogStore


class PayloadTransport:
    def __init__(self, url: str, db_path: Path, dsn: str = "") -> None:
        self.url, self.db_path, self.dsn = url, db_path, dsn

    def request_sync(self, operation, payload=None, *, timeout=30):
        key_path = self.db_path.parent / ".runner-service-key"
        if not key_path.exists():
            key_path.write_bytes(os.urandom(32))
        with httpx.Client(trust_env=False) as client:
            response = client.post(
                self.url + "/api/internal/runner/" + operation,
                content=json.dumps(payload or {}), timeout=timeout,
                headers={"Content-Type": "application/json", "X-Test-Payload-DB": str(self.db_path),
                         "X-Test-Payload-DSN": self.dsn,
                         "Authorization": "Bearer " + key_path.read_bytes().hex()},
            )
        response.raise_for_status()
        return response.json()

    async def request(self, operation, payload=None, *, timeout=30):
        return await asyncio.to_thread(self.request_sync, operation, payload, timeout=timeout)


def write_payload_sync(store, record, summary, duration_ms, error):
    payload = asdict(record)
    payload.update(response=asdict(summary) if summary else None, duration_ms=duration_ms, error=error)
    store._transport.request_sync("payloads/completed", payload)
    store._transport.request_sync("payloads/flush", {"session_id": record.session_id})


async def flush_payloads(store):
    for session_id in ("s1", "s2"):
        await store.close_session(session_id)


def purge_payload_sync(store, session_id):
    store._transport.request_sync("payloads/purge", {"session_id": session_id})


@pytest.fixture(scope="session")
def go_payload_url(tmp_path_factory):
    root = Path(__file__).resolve().parents[2]
    binary = tmp_path_factory.mktemp("payload-binary") / "payload-store.test"
    subprocess.run(["go", "test", "-c", "./internal/server", "-o", str(binary)], cwd=root / "ba", check=True, capture_output=True)
    process = subprocess.Popen(
        [str(binary), "-test.run=^TestPayloadStoreProcessFixture$", "-test.timeout=300s"],
        env={**os.environ, "BLADE_PAYLOAD_STORE_FIXTURE": "1"},
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )
    try:
        line = process.stdout.readline()
        assert line.startswith("payload-url="), line
        yield line.strip().removeprefix("payload-url=")
    finally:
        output, error = process.communicate("stop\n", timeout=10)
        assert process.returncode == 0, output + error


@pytest.fixture
def go_payload_store(monkeypatch, go_payload_url):
    initialize = PayloadLogStore.__init__

    def initialize_test_store(store, db_path):
        initialize(store, db_path)
        store.set_transport(None)
        # Existing standalone logger fixtures name these sessions without an Engine.
        with store._sessionmaker() as connection:
            for session_id in ("s1", "s2"):
                if connection.get(SessionRow, session_id) is None:
                    connection.execute(sa.insert(SessionRow).values(
                        id=session_id, user_id="fixture", intent="fixture",
                        created_at="2026-01-01", updated_at="2026-10-27",
                    ))
            connection.commit()

    def wire(store, _transport):
        database = store._sessionmaker.kw["bind"]
        dsn = ""
        if database.dialect.name == "postgresql":
            dsn = database.url.render_as_string(hide_password=False).replace("postgresql+psycopg://", "postgresql://")
        store._transport = PayloadTransport(go_payload_url, store._db_path, dsn)

    monkeypatch.setattr(PayloadLogStore, "set_transport", wire)
    monkeypatch.setattr(PayloadLogStore, "__init__", initialize_test_store)

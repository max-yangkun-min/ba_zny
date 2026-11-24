"""Actual Redis Lua admission and same-command retries, without external services."""
from __future__ import annotations

import json
from pathlib import Path
import subprocess
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import redis.asyncio as redis

from blade_agent.host.runner_port import RunDeliveryRejected, RunTicket
from blade_agent.server import service_auth
from blade_agent.server.runner_adapter import RunnerAdapter
from blade_agent.server.runner_dispatch import ChatInput, stop_run, submit_run
from blade_agent.server.session_message_queue import SessionMessageQueueService, SessionMessageQueueStore

pytestmark = pytest.mark.process


@pytest.fixture(scope="module")
def redis_address(tmp_path_factory):
    """Use the repository's existing miniredis dependency and real Redis protocol."""
    root = tmp_path_factory.mktemp("queue-redis")
    source = root / "main.go"
    source.write_text('''package main
import ("bufio"; "fmt"; "os"; "github.com/alicebob/miniredis/v2")
func main() {
    server, err := miniredis.Run(); if err != nil { panic(err) }; defer server.Close()
    fmt.Println(server.Addr())
    _, _ = bufio.NewReader(os.Stdin).ReadString('\\n')
}
''')
    binary = root / "redis-fixture"
    subprocess.run(["go", "build", "-o", str(binary), str(source)],
                   cwd=Path(__file__).parents[1] / "ba", check=True, capture_output=True, timeout=90)
    process = subprocess.Popen([str(binary)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        address = process.stdout.readline().strip()
        assert address.startswith("127.0.0.1:"), address
        yield address
    finally:
        process.communicate("\n", timeout=5)
        assert process.returncode == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("operation,limit", [("start", 10000), ("append", 1000), ("stop", 1000)])
async def test_capacity_refusal_never_writes_or_changes_stream(redis_address, tmp_path, operation, limit):
    client = redis.from_url("redis://" + redis_address, decode_responses=True)
    try:
        await client.flushdb()
        service_auth.configure(tmp_path)
        engine = SimpleNamespace(get_session=lambda sid: SimpleNamespace(user_id="u", status="created"))
        adapter = RunnerAdapter(engine, client, None, None)
        ticket = RunTicket("s", "fixed")
        stream = "runs:pending" if operation == "start" else "sess:{s}:cmd"
        pipeline = client.pipeline(transaction=False)
        for index in range(limit):
            pipeline.xadd(stream, {"payload": f"unchanged-{index}"})
        await pipeline.execute()
        original = await client.xrange(stream)

        async def send():
            if operation == "start":
                return await submit_run(engine, client, session_id="s", user_id="u", run_id=ticket.run_id,
                                        input=ChatInput(message="new input"))
            if operation == "append":
                return await adapter.append_input(ticket, "new input", command_id="Q")
            return await stop_run(client, ticket)

        with pytest.raises(RunDeliveryRejected) as error:
            await send()
        assert error.value.ticket == ticket
        assert await client.xlen(stream) == limit
        assert await client.xrange(stream) == original
        await client.xdel(stream, original[0][0])
        await send()
        assert await client.xlen(stream) == limit
        payload = json.loads((await client.xrevrange(stream, count=1))[0][1]["payload"])
        assert payload["kind"] == {"start": "start", "append": "AppendInput", "stop": "StopRun"}[operation]
    finally:
        await client.aclose()


@pytest.mark.asyncio
async def test_reply_lost_after_real_redis_write_reuses_command_identity(redis_address, tmp_path):
    client = redis.from_url("redis://" + redis_address, decode_responses=True)
    try:
        await client.flushdb()
        class LoseFirstReply:
            lost = False

            async def eval(self, *args):
                result = await client.eval(*args)
                if not self.lost:
                    self.lost = True
                    raise OSError("reply lost after Redis committed XADD")
                return result

        adapter = RunnerAdapter(None, LoseFirstReply(), None, None)
        queue = SessionMessageQueueService(SessionMessageQueueStore(tmp_path / "queue.db"))
        queue.set_run_active_resolver(AsyncMock(return_value=True))

        async def send(sid, rid, command_id, content):
            await adapter.append_input(RunTicket(sid, rid), content, command_id=command_id)

        queue.set_runner_delivery(AsyncMock(return_value="r1"), send)
        item = (await queue.enqueue("s", "one notification", dispatch=False)).items[0]
        with pytest.raises(OSError):
            await queue.deliver("s", item.id, expected_version=item.version)
        assert await client.xlen("sess:{s}:cmd") == 1
        await queue.dispatch_next("s")
        commands = [json.loads(row[1]["payload"]) for row in await client.xrange("sess:{s}:cmd")]
        assert len(commands) == 2 and commands[0] == commands[1]
        assert commands[0]["id"] == item.id
        assert commands[0]["payload"] == {"run_id": "r1", "message": "one notification"}
        await queue.dispatch_next("s")
        assert await client.xlen("sess:{s}:cmd") == 2
    finally:
        await client.aclose()

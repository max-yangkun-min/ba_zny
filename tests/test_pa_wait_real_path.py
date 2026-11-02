"""PA instruction during native AskUserQuestion uses SDK, queue, runner and app RPC."""
import asyncio
import json
import os
from pathlib import Path
import socket
import sys

import httpx
import pytest

from blade_agent.host.sessions import SessionManager
from blade_agent.server import service_auth
from blade_agent.server.session_message_queue import SessionMessageQueueStore
from tests._helpers.history import bind_offline_history
from tests.test_replay_public_lifecycle import replay_public_binary  # noqa: F401

pytestmark = [pytest.mark.process, pytest.mark.asyncio]


async def test_pa_event_releases_native_wait(tmp_path, replay_public_binary):  # noqa: F811
    root = Path(__file__).parents[1]
    manager = SessionManager(tmp_path / 'workspace')
    bind_offline_history(manager)
    manager.create_session('pa-wait01', 'PA wait', user_id='u')
    SessionMessageQueueStore(manager.workspace / '.sessions.db')
    service_auth.configure(manager.workspace)
    service_auth._load_or_create_key()
    ready = tmp_path / 'ready.json'
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        port = listener.getsockname()[1]
    url = f'http://127.0.0.1:{port}'
    processes = []
    logs = []
    try:
        for name, command, extra in [
            ('worker', [sys.executable, '-m', 'tests._helpers.session_topology_worker', str(manager.workspace), str(ready), str(port)], {}),
            ('go', [str(replay_public_binary), '-test.run=^TestReplayPublicFixtureServer$', '-test.v'], {
                'BLADE_REPLAY_WORKSPACE': str(manager.workspace), 'BLADE_REPLAY_PYTHON_URL': url,
                'BLADE_REPLAY_READY': str(ready), 'BLADE_TOPOLOGY_WORKERS': url, 'BLADE_PA_WAIT_FIXTURE': '1',
            }),
        ]:
            log = (tmp_path / f'{name}.log').open('wb')
            logs.append(log)
            processes.append(await asyncio.create_subprocess_exec(*command, cwd=root, env={**os.environ, **extra}, stdin=asyncio.subprocess.PIPE, stdout=log, stderr=log))
        async with httpx.AsyncClient() as http:
            async with asyncio.timeout(30):
                while True:
                    try:
                        if ready.exists() and (await http.get(url + '/fixture/health')).json()['attached']:
                            break
                    except httpx.HTTPError:
                        pass
                    await asyncio.sleep(.02)
        command = [str(root / 'apps/personal-agent/node_modules/.bin/tsx'), 'tests/pa-wait-real-path.ts', json.loads(ready.read_text())['socket'], str(tmp_path / 'pa'), str(manager.workspace)]
        node = await asyncio.create_subprocess_exec(*command, cwd=root / 'apps/personal-agent', stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        processes.append(node)
        stdout, stderr = await asyncio.wait_for(node.communicate(), 90)
        print(stderr.decode())
        assert node.returncode == 0, (stdout.decode(), stderr.decode(), [(p.name, p.read_text()) for p in tmp_path.glob('*.log')])
        print(stdout.decode())
    finally:
        for proc in reversed(processes):
            if proc.returncode is None:
                proc.terminate()
            await asyncio.wait_for(proc.wait(), 10)
        for log in logs:
            log.close()

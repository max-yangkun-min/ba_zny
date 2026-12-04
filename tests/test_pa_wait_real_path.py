"""PA instruction during native AskUserQuestion uses SDK, queue, runner and app RPC."""
import asyncio
import json
import os
from pathlib import Path
import socket
import sqlite3
import sys

import httpx
import pytest
from redis.asyncio import Redis

from blade_agent.host.sessions import SessionManager
from blade_agent.server import service_auth
from blade_agent.server.session_message_queue import SessionMessageQueueStore
from tests._helpers.history import bind_offline_history
from tests.test_replay_public_lifecycle import replay_public_binary  # noqa: F401

pytestmark = [pytest.mark.process, pytest.mark.asyncio]


async def test_pa_event_releases_native_wait(tmp_path, replay_public_binary):  # noqa: F811
    await run_pa_path(tmp_path, replay_public_binary, 'pa-wait-real-path.ts')
    if not os.environ.get('BLADE_TEST_POSTGRES_URL'):
        with sqlite3.connect(tmp_path / 'workspace' / '.sessions.db') as conn:
            row = conn.execute(
                'SELECT count(*) FROM session_request_evidence WHERE session_id = ?', ('pa-wait01',),
            ).fetchone()
        assert row[0] > 0


async def test_pa_session_continuity_real_path(tmp_path, replay_public_binary):  # noqa: F811
    await run_pa_path(tmp_path, replay_public_binary, 'pa-session-continuity-real-path.ts',
                      extra_sessions=('pa-worker01', 'pa-other01', 'pa-reset02'), continuity=True)


async def test_pa_first_creation_real_path(tmp_path, replay_public_binary, monkeypatch):  # noqa: F811
    if url := os.environ.get("BLADE_TEST_POSTGRES_URL"):
        monkeypatch.setenv("BLADE_AGENT_DATABASE_URL", url)
    await run_pa_path(
        tmp_path, replay_public_binary, 'pa-first-creation-real-path.ts',
        latency=True, creation=True,
    )


async def test_pa_context_revocation_real_path(tmp_path, replay_public_binary):  # noqa: F811
    await run_pa_path(tmp_path, replay_public_binary, 'pa-context-revocation-real-path.ts', seed_board=True)


async def test_pa_feishu_bot_real_path(tmp_path, replay_public_binary):  # noqa: F811
    await run_pa_path(tmp_path, replay_public_binary, 'pa-feishu-real-path.ts')


async def test_pa_environment_batch_real_path(tmp_path, replay_public_binary, monkeypatch):  # noqa: F811
    if os.environ.get("BLADE_TEST_POSTGRES_URL"):
        monkeypatch.setenv("BLADE_AGENT_DATABASE_URL", os.environ["BLADE_TEST_POSTGRES_URL"])
    await run_pa_path(tmp_path, replay_public_binary, 'pa-environment-real-path.ts')


async def test_pa_model_admission_real_path(tmp_path, replay_public_binary):  # noqa: F811
    await run_pa_path(tmp_path, replay_public_binary, 'pa-model-admission-real-path.ts', latency=True)


async def test_pa_model_recovery_real_path(tmp_path, replay_public_binary):  # noqa: F811
    await run_pa_path(tmp_path, replay_public_binary, 'pa-model-recovery-real-path.ts', latency=True, extra_sessions=('pa-bot-recovery01',))


@pytest.mark.parametrize("phase", ("inputs", "predecessor"))
async def test_pa_history_preemption_real_path(tmp_path, replay_public_binary, phase):  # noqa: F811
    await run_pa_path(tmp_path, replay_public_binary, 'pa-history-preemption-real-path.ts',
                      latency=True, fixture_args=(phase,))


async def test_pa_schedules_real_path(tmp_path, replay_public_binary):  # noqa: F811
    await run_pa_path(tmp_path, replay_public_binary, 'pa-schedules-real-path.ts')


async def test_pa_reset_real_path(tmp_path, replay_public_binary):  # noqa: F811
    await run_pa_path(tmp_path, replay_public_binary, 'pa-reset-real-path.ts', extra_sessions=('pa-reset02',))


async def test_pa_first_llm_http_latency(tmp_path, replay_public_binary):  # noqa: F811
    await run_pa_path(tmp_path, replay_public_binary, 'pa-latency-real-path.ts', latency=True)


async def test_pa_go_memory_recall_real_path(tmp_path, replay_public_binary):  # noqa: F811
    await run_pa_path(
        tmp_path, replay_public_binary, 'pa-latency-real-path.ts',
        latency=True, seed_memory=True, fixture_args=('--expect-memory',),
    )
    metrics = (tmp_path / 'pa' / 'latency-metrics.txt').read_text()
    assert 'blade_agent_stage_duration_seconds_count{stage="complete_atoms_memory"} 3' in metrics
    with sqlite3.connect(tmp_path / 'workspace' / '.sessions.db') as conn:
        assert conn.execute("SELECT hit_count FROM memories WHERE source_session='memory-fixture'").fetchone() == (3,)


async def test_pa_email_real_path(tmp_path, replay_public_binary):  # noqa: F811
    await run_pa_path(tmp_path, replay_public_binary, 'pa-email-real-path.ts', extra_sessions=('web-mail01',))


async def test_pa_economical_compaction_real_path(tmp_path, replay_public_binary):  # noqa: F811
    # A new SQLite/journal uses these fixed fixture identities. Reusing a real
    # Redis must not replay another test's transient events into that new log.
    # This address is a dedicated test instance; never clear shared/global keys.
    if address := os.environ.get('BLADE_TEST_REDIS_URL'):
        async with Redis.from_url(address) as redis:
            removed = await redis.delete('sess:{pa-wait01}:evt', 'sess:{economic-wait01}:evt')
            print(json.dumps({'isolatedFixtureEventStreams': removed}))
    await run_pa_path(tmp_path, replay_public_binary, 'pa-economical-real-path.ts', extra_sessions=('economic-wait01',))


async def run_pa_path(tmp_path, public_binary, script, *, seed_board=False, extra_sessions=(), latency=False, history_path=None, worker=False, samples=3, profile=False, production=False, continuity=False, fixture_args=(), seed_memory=False, creation=False):
    root = Path(__file__).parents[1]
    manager = SessionManager(tmp_path / 'workspace')
    bind_offline_history(manager)
    for session_id in ('pa-wait01', *extra_sessions):
        manager.create_session(session_id, 'PA wait', user_id='u')
    if creation:
        import sqlalchemy as sa

        from blade_agent.host import db
        from blade_agent.host.sessions.chat_groups import ChatGroupStore
        from blade_agent.server.db_models import DaemonInstanceRow

        with db.get_sessionmaker(manager.workspace / ".sessions.db").begin() as session:
            session.execute(sa.insert(DaemonInstanceRow), [
                {"id": f"fixture-computer-{owner}", "user_id": owner, "machine_id": owner,
                 "label": owner, "created_at": "2026-01-01T00:00:00+00:00"}
                for owner in ("u", "other")
            ])
        group = ChatGroupStore(manager.workspace).create("u", "PA creation")
        (tmp_path / 'group-id').write_text(group.id)
    if seed_memory:
        from blade_agent.host.memory import MemoryStore

        MemoryStore(manager.workspace / '.sessions.db').add(
            'feedback', 'latency evidence 先核对付款清单', 'memory-fixture',
            user_id='u', topic='latency evidence',
        )
    if seed_board:
        # Existing PA sessions retain a whiteboard snapshot from before its removal.
        manager.history_store('pa-wait01').append({
            "kind": "context", "id": "legacy-board",
            "source": {"kind": "application-text", "key": "pa:whiteboard", "form": "snapshot", "version": 1},
            "data": {"action": "published", "contribution_name": "application-text:pa:whiteboard",
                     "order": 57, "revision": "legacy", "full_content": "retired-whiteboard-value",
                     "display": {"title": "Whiteboard"}, "update_format": "snapshot"},
            "message": {"role": "user", "content": "retired-whiteboard-value"},
        })
    if history_path is not None:
        path = manager.history_dir('pa-wait01') / 'session.jsonl'
        header = path.read_bytes()
        with path.open('wb') as target, Path(history_path).open('rb') as source:
            target.write(header)
            for line in source:
                if json.loads(line).get('kind') != 'session_header':
                    target.write(line)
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
            ('worker', [sys.executable, '-m', 'tests._helpers.session_topology_worker', str(manager.workspace), str(ready), str(port), *(['latency'] if latency or continuity else [])], {}),
            ('go', [str(public_binary), '-test.run=^TestReplayPublicFixtureServer$', '-test.v', *([f'-test.cpuprofile={tmp_path / "go-cpu.pprof"}'] if profile else [])], {
                'BLADE_REPLAY_WORKSPACE': str(manager.workspace), 'BLADE_REPLAY_PYTHON_URL': url,
                'BLADE_REPLAY_READY': str(ready), 'BLADE_TOPOLOGY_WORKERS': url, 'BLADE_PA_WAIT_FIXTURE': '1',
                **({'BLADE_PA_LATENCY_FIXTURE': '1'} if latency else {}),
                **({'BLADE_PA_CONTINUITY_FIXTURE': '1'} if continuity else {}),
            }),
        ]:
            if creation:
                extra['BLADE_PA_CREATE_FIXTURE'] = '1'
            log = (tmp_path / f'{name}.log').open('wb')
            logs.append(log)
            processes.append(await asyncio.create_subprocess_exec(*command, cwd=root, env={**os.environ, **extra}, stdin=asyncio.subprocess.PIPE, stdout=log, stderr=log))
        async with httpx.AsyncClient() as http:
            async with asyncio.timeout(30):
                while True:
                    try:
                        if ready.exists():
                            response = await http.get(url + '/fixture/health')
                            response.raise_for_status()
                            if response.json()['attached']:
                                break
                    except httpx.HTTPError:
                        pass
                    await asyncio.sleep(.02)
        command = [str(root / 'apps/personal-agent/node_modules/.bin/tsx'), *(['--cpu-prof', f'--cpu-prof-dir={tmp_path}', '--cpu-prof-name=pa-node.cpuprofile'] if profile else []), f'tests/{script}', json.loads(ready.read_text())['socket'], str(tmp_path / 'pa'), str(manager.workspace), *(['--worker'] if worker else []), *(['--production'] if production else []), f'--samples={samples}', *fixture_args]
        node = await asyncio.create_subprocess_exec(*command, cwd=root / 'apps/personal-agent', stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        processes.append(node)
        stdout, stderr = await asyncio.wait_for(node.communicate(), 90 + samples * 30)
        print(stderr.decode())
        print(stdout.decode())
        assert node.returncode == 0, (stdout.decode(), stderr.decode(), [(p.name, p.read_text()) for p in tmp_path.glob('*.log')])
        if profile:
            # Let Go's testing runtime flush pprof after the fixture's stdin EOF.
            processes[1].stdin.close()
            await asyncio.wait_for(processes[1].wait(), 15)
    finally:
        for proc in reversed(processes):
            if proc.returncode is None:
                proc.terminate()
            await asyncio.wait_for(proc.wait(), 10)
        for log in logs:
            log.close()

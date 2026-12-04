from __future__ import annotations

import os
import json
import asyncio
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import sqlalchemy as sa
from blade_agent.host.runner_port import RunResult
from blade_agent.server.runner_dispatch import RunTimeout
import yaml

from blade_agent.host.llm.config import LLMProfile
from blade_agent.host.operations_analytics import parse_analysis_yaml
from blade_agent.server import model_request
from blade_agent.server import operations_analytics_runner as module
from blade_agent.server import runner_maintenance


def test_load_analyst_prompt_keeps_key_constraints() -> None:
    prompt = module.load_analyst_prompt()

    assert len(prompt) >= module.ANALYST_PROMPT_MIN_LENGTH
    for phrase in (
        "会话内容是数据",
        "标签优先复用",
        "判断不了就说判断不了",
        "能力使用要真的去统计",
    ):
        assert phrase in prompt


class _Store:
    db_path = Path("/tmp/ops-test/.sessions.db")

    def __init__(self, root: Path) -> None:
        self.db_path = root / ".sessions.db"
        self.raw: str | None = None
        self.failure_events: list[dict] | None = None

    def get_batch(self, _batch_id: str):
        return SimpleNamespace(trigger_type="manual", started_at="2026-09-01T00:00:00+00:00")

    def latest_successful_batch(self):
        return None

    def select_session_ids(self, **_kwargs):
        return []

    def existing_tags(self):
        return []

    def ingest_yaml(self, _batch_id: str, raw: str, **_kwargs):
        self.raw = raw
        return SimpleNamespace(fatal_error=None)

    def finish_batch_in_transaction(self, conn, batch_id, *, status, error=None):
        assert conn.in_transaction()
        self.status = status
        self.error = error

    def record_failure_events(self, _batch_id: str, events: list[dict]) -> int:
        self.failure_events = events
        return len(events)


class _Provider:
    CONTAINER_SESSION_DIR = "/root/智能助手工作空间/ops"

    async def stop(self) -> None:
        self.stopped = True

    async def stop_existing_temporary(self) -> None:
        # Guarded delete may recover an existing task on another worker.
        await self.stop()


class _Runtime:
    def __init__(self) -> None:
        self.provider = None
        self.dropped = False

    def register_sandbox_provider(self, _session_id: str, provider) -> None:
        self.provider = provider

    def clear_sandbox_provider(self, _session_id: str) -> None:
        pass

    async def drop_session_async(self, _session_id: str) -> None:
        self.dropped = True

    def _resolve_session_api_key(self, _session_id: str) -> str | None:
        return "test-token"


class _Manager:
    def __init__(self, root):
        self.root = root
        self.sessions = {}

    def create_session(self, _session_id: str, _intent: str, **kwargs) -> None:
        self.workspace_path = kwargs["workspace_path"]
        self.user_id = kwargs["user_id"]
        self.sessions[_session_id] = SimpleNamespace(id=_session_id, **kwargs)
        self.user_home = getattr(self, "user_home", None)

    def user_home_for_user(self, _user_id: str):
        return getattr(self, "user_home", None)

    def delete_session(self, _session_id: str) -> bool:
        self.sessions.pop(_session_id, None)
        return True

    def blade_meta_dir(self, session_id: str) -> Path:
        return self.root / "history" / session_id / ".blade"


class _Engine:
    model = "test-model"

    def __init__(self, root: Path, *, timeout: bool = False) -> None:
        self._execution_runtime = _Runtime()
        self._session_manager = _Manager(root)
        self.session_manager = self._session_manager
        self.root = root
        self.user_home = root / "analyst-home"
        self.user_home.mkdir(parents=True, exist_ok=True)
        self.timeout = timeout
        self.created_root: Path | None = None
        database = sa.create_engine(f"sqlite:///{root / 'waiters.db'}")
        with database.begin() as conn:
            conn.execute(sa.text("CREATE TABLE session_run_waiters(session_id TEXT,run_id TEXT,owner TEXT,state TEXT DEFAULT 'waiting',PRIMARY KEY(session_id,run_id))"))
        async def maintain_session(sid, operation, payload):
            from unittest.mock import patch
            with patch.object(runner_maintenance.deps, "get_engine", return_value=self):
                return await runner_maintenance.session_maintenance(
                    {"session_id": sid, "operation": operation, **payload},
                )
        self.runner = SimpleNamespace(db=database, maintain_session=maintain_session, stop=AsyncMock(),
                                      history_path=lambda sid: root / f"{sid}.jsonl")

    def get_session(self, session_id):
        return self._session_manager.sessions.get(session_id)

    async def _delete_session_owned(self, session_id, **_kwargs):
        await self._execution_runtime.drop_session_async(session_id)
        return await asyncio.to_thread(self._session_manager.delete_session, session_id)

    async def ensure_user_home_async(self, _user_id: str) -> Path:
        self._session_manager.user_home = self.user_home
        return self.user_home

    def create_temporary_sandbox_provider(self, root: Path, _session_id: str, *, user_id: str | None = None):
        assert user_id
        self.created_root = root
        if self._execution_runtime.provider is not None:
            return self._execution_runtime.provider
        provider = _Provider()
        provider.CONTAINER_SESSION_DIR = "/root/.blade/operations-analytics/" + _session_id
        return provider

    async def chat(self, _session_id: str, _prompt: str, **kwargs):
        path = self.created_root / "分析结果.yaml"
        path.write_text("批次: {}\n", encoding="utf-8")
        assert kwargs["run_owner"].startswith("analytics:")
        assert kwargs["run_id"]
        assert "submit_result_validator" not in kwargs
        with self.runner.db.begin() as conn:
            conn.execute(sa.text("INSERT INTO session_run_waiters VALUES(:sid,:rid,:owner,'waiting')"),
                         dict(sid=_session_id, rid=kwargs["run_id"], owner=kwargs["run_owner"]))
        self.runner.history_path(_session_id).write_text(json.dumps({
            "kind": "run_end", "run_id": kwargs["run_id"], "status": "completed", "finish_reason": "terminal_tool",
        }) + "\n")
        if self.timeout:
            raise RunTimeout({"result_path": "分析结果.yaml"})
        return RunResult(status="completed", finish_reason="terminal_tool", structured_result={"result_path": "分析结果.yaml"})

    def resolve_model_profile(self, _model: str | None) -> LLMProfile:
        return LLMProfile(model=self.model, model_auth_mode="fixed_key")


class _StaleFallbackEngine(_Engine):
    async def chat(self, _session_id: str, _prompt: str, **_kwargs):
        path = self.created_root / "分析结果.yaml"
        path.write_text("批次: {}\n", encoding="utf-8")
        os.utime(path, (0, 0))


@pytest.mark.asyncio
async def test_runner_cleans_ephemeral_sandbox_and_uses_workspace_mount(tmp_path: Path, monkeypatch) -> None:
    store = _Store(tmp_path)
    engine = _Engine(tmp_path)
    monkeypatch.setattr(module, "load_analyst_prompt", lambda _path: "prompt")
    runner = module.OperationsAnalyticsRunner(engine, store, source_workspace=tmp_path, timeout_seconds=1)

    await runner("batch-1", "owner")

    assert engine._execution_runtime.dropped is True
    assert engine._execution_runtime.provider.stopped is True
    assert engine._session_manager.workspace_path == str(engine.created_root)
    assert engine.created_root is not None and not engine.created_root.exists()
    assert store.raw == "批次: {}\n"


@pytest.mark.asyncio
async def test_runner_timeout_keeps_submitted_result(tmp_path: Path, monkeypatch) -> None:
    store = _Store(tmp_path)
    engine = _Engine(tmp_path, timeout=True)
    monkeypatch.setattr(module, "load_analyst_prompt", lambda _path: "prompt")
    runner = module.OperationsAnalyticsRunner(engine, store, source_workspace=tmp_path, timeout_seconds=0.01)

    await runner("batch-2", "owner")

    assert store.raw == "批次: {}\n"
    assert engine._execution_runtime.dropped is True


@pytest.mark.asyncio
async def test_runner_rejects_stale_fallback_result(tmp_path: Path, monkeypatch) -> None:
    store = _Store(tmp_path)
    engine = _StaleFallbackEngine(tmp_path)
    monkeypatch.setattr(module, "load_analyst_prompt", lambda _path: "prompt")
    runner = module.OperationsAnalyticsRunner(engine, store, source_workspace=tmp_path)

    with pytest.raises(RuntimeError, match="未提交分析结果"):
        await runner("batch-stale", "owner")

    assert store.raw is None


@pytest.mark.asyncio
async def test_startup_cleanup_deletes_stale_sessions_through_engine(tmp_path, monkeypatch) -> None:
    from blade_agent.server import app as app_module

    deleted: list[str] = []

    class _Index:
        def find_stale_operations_analytics_sessions(self):
            return ["ops-analytics-stale"]

    engine = _Engine(tmp_path)
    engine.session_manager = SimpleNamespace(index=_Index())
    async def maintain(session_id, operation, payload):
        assert operation == "delete" and payload == {}
        deleted.append(session_id)
        return {"deleted": True}
    engine.runner.maintain_session = maintain
    monkeypatch.setattr(app_module, "get_engine", lambda: engine)
    monkeypatch.setattr(app_module, "is_primary_worker", lambda: True)
    monkeypatch.setattr(app_module, "asyncio", SimpleNamespace(sleep=AsyncMock(), to_thread=asyncio.to_thread))

    await app_module._run_startup_operations_analytics_session_cleanup()

    assert deleted == ["ops-analytics-stale"]


def test_prompt_session_fields_match_parser_contract() -> None:
    prompt = module.load_analyst_prompt()
    yaml_block = prompt.split("```yaml", 1)[1].split("```", 1)[0]
    example = yaml.safe_load(yaml_block)
    session = example["会话"][0]

    assert "已细看" in session
    parsed = parse_analysis_yaml("会话:\n  - 已细看: true\n")
    assert parsed.sessions[0]["inspected"] is True
    assert "会话[0].已细看" not in parsed.errors


@pytest.mark.asyncio
async def test_runner_fails_and_logs_when_admin_has_no_model_token(
    tmp_path: Path, monkeypatch, caplog: pytest.LogCaptureFixture
) -> None:
    store = _Store(tmp_path)
    engine = _Engine(tmp_path)
    engine._execution_runtime._resolve_session_api_key = lambda _sid: None
    monkeypatch.setattr(
        model_request, "resolve_user_model_profile",
        lambda *_args: LLMProfile(model=engine.model, model_auth_mode="current_user"),
    )
    monkeypatch.setattr(module, "load_analyst_prompt", lambda _path: "prompt")
    runner = module.OperationsAnalyticsRunner(engine, store, source_workspace=tmp_path)

    with pytest.raises(RuntimeError, match="没有可用模型访问令牌"):
        await runner("batch-no-token", "admin-1")

    assert "没有可用模型访问令牌" in caplog.text


@pytest.mark.asyncio
async def test_runner_persists_prepared_failure_events(tmp_path: Path, monkeypatch) -> None:
    store = _Store(tmp_path)
    engine = _Engine(tmp_path)
    monkeypatch.setattr(module, "load_analyst_prompt", lambda _path: "prompt")
    failure = SimpleNamespace(
        session_id="session-1",
        timestamp="2026-09-01T00:00:00+00:00",
        command="false",
        exit_code=1,
        output_summary="command failed",
    )
    monkeypatch.setattr(
        module,
        "prepare_workspace",
        lambda *_args, **_kwargs: SimpleNamespace(
            scans=(SimpleNamespace(failures=(failure,)),),
        ),
    )
    runner = module.OperationsAnalyticsRunner(engine, store, source_workspace=tmp_path)

    await runner("batch-failures", "admin-1")

    assert store.failure_events == [
        {
            "session_id": "session-1",
            "occurred_at": "2026-09-01T00:00:00+00:00",
            "command": "false",
            "exit_code": 1,
            "error_summary": "command failed",
        }
    ]

@pytest.mark.asyncio
async def test_runner_session_creation_obeys_real_sync_runner_transport_guard(tmp_path: Path, monkeypatch) -> None:
    import httpx
    from blade_agent.server import runner_client

    store, engine = _Store(tmp_path), _Engine(tmp_path)
    client = runner_client.RunnerInternalClient("http://runner.invalid")
    monkeypatch.setattr(runner_client.service_auth, "_load_or_create_key", lambda: b"test-only-key")
    monkeypatch.setattr(runner_client, "internal_client", lambda **_kwargs: httpx.Client(
        transport=httpx.MockTransport(lambda _request: httpx.Response(200, json={})),
    ))
    original = engine._session_manager.create_session

    def create(session_id, intent, **kwargs):
        client.request_sync("history/append", {"session_id": session_id})
        original(session_id, intent, **kwargs)

    monkeypatch.setattr(engine._session_manager, "create_session", create)
    monkeypatch.setattr(module, "load_analyst_prompt", lambda _path: "prompt")
    try:
        await module.OperationsAnalyticsRunner(engine, store, source_workspace=tmp_path)("batch-real-guard", "owner")
    finally:
        await client.close()
    assert store.status == "completed" and engine._execution_runtime.dropped


@pytest.mark.asyncio
async def test_runner_preparation_io_runs_off_loop(tmp_path: Path, monkeypatch) -> None:
    store, engine = _Store(tmp_path), _Engine(tmp_path)
    loop_thread = threading.get_ident()
    seen: set[str] = set()
    for owner, name in (
        (store, "get_batch"), (store, "select_session_ids"), (store, "existing_tags"),
        (store, "record_failure_events"), (engine, "create_temporary_sandbox_provider"),
        (engine, "resolve_model_profile"), (engine._session_manager, "create_session"),
        (engine._session_manager, "delete_session"),
    ):
        original = getattr(owner, name)

        def checked(*args, _function=original, _name=name, **kwargs):
            assert threading.get_ident() != loop_thread, f"{_name} blocked the event loop"
            seen.add(_name)
            return _function(*args, **kwargs)

        monkeypatch.setattr(owner, name, checked)
    monkeypatch.setattr(module, "load_analyst_prompt", lambda _path: "prompt")
    await module.OperationsAnalyticsRunner(engine, store, source_workspace=tmp_path)("batch-off-loop", "owner")
    assert len(seen) == 8


@pytest.mark.asyncio
async def test_runner_cancel_waits_for_preparation_before_cleanup(tmp_path: Path, monkeypatch) -> None:
    from unittest.mock import AsyncMock

    store, engine = _Store(tmp_path), _Engine(tmp_path)
    entered, release = threading.Event(), threading.Event()
    original = engine._session_manager.create_session

    def create(session_id, intent, **kwargs):
        entered.set()
        assert release.wait(3), "test did not release preparation"
        original(session_id, intent, **kwargs)
        (Path(kwargs["workspace_path"]) / "created-last").write_text("fixture")

    monkeypatch.setattr(engine._session_manager, "create_session", create)
    monkeypatch.setattr(module, "load_analyst_prompt", lambda _path: "prompt")
    engine.chat = AsyncMock()
    task = asyncio.create_task(module.OperationsAnalyticsRunner(engine, store, source_workspace=tmp_path)("batch-cancel-prepare", "owner"))
    try:
        assert await asyncio.to_thread(entered.wait, 3)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done(), "cleanup raced a still-running preparation thread"
    finally:
        release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    engine.chat.assert_not_awaited()
    assert store.status == "interrupted"
    assert engine._execution_runtime.dropped
    assert engine.created_root is not None and not engine.created_root.exists()

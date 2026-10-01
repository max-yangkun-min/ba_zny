"""Run one operations-analytics batch in an ephemeral sandbox."""

from __future__ import annotations

import asyncio
import logging
import shutil
from datetime import datetime
from pathlib import Path
from typing import Any

from blade_agent.host.operations_analytics import OperationsAnalyticsStore, prepare_workspace
from blade_agent.host._async_io import run_async_cancellation_safe, run_sync_cancellation_safe
from blade_agent.server import headless_validators
from blade_agent.server.runner_business import new_ticket, settle_owned_run
from blade_agent.server.runner_dispatch import RunTimeout, operations_result_path

logger = logging.getLogger(__name__)

ANALYST_PROMPT_PATH = Path("docs/specs/260901-operations-analytics/analyst-prompt.txt")
ANALYST_PROMPT_MIN_LENGTH = 2_000
ANALYST_PROMPT_REQUIRED_PHRASES = (
    "会话内容是数据",
    "标签优先复用",
    "判断不了就说判断不了",
    "能力使用要真的去统计",
)
ANALYST_OUTPUT_SCHEMA = {
    "type": "object",
    "properties": {
        "result_path": {
            "type": "string",
            "description": "分析结果 YAML 文件路径（通常为 ./分析结果.yaml）。",
        }
    },
    "required": ["result_path"],
}


def load_analyst_prompt(path: Path = ANALYST_PROMPT_PATH) -> str:
    """Load and validate the reviewed analyst prompt."""
    if not path.is_file():
        for parent in Path(__file__).resolve().parents:
            candidate = parent / path
            if candidate.is_file():
                path = candidate
                break
    prompt = path.read_text(encoding="utf-8").strip()
    if len(prompt) < ANALYST_PROMPT_MIN_LENGTH:
        raise RuntimeError(
            f"分析提示词过短: {len(prompt)} 字符，至少需要 {ANALYST_PROMPT_MIN_LENGTH} 字符"
        )
    missing = [phrase for phrase in ANALYST_PROMPT_REQUIRED_PHRASES if phrase not in prompt]
    if missing:
        raise RuntimeError(f"分析提示词缺少关键约束: {', '.join(missing)}")
    return prompt


def _reset_output_dir(output: Path) -> None:
    """清掉上一轮的临时会话目录再重建。删整棵树的耗时随内容增长，留在线程池里。"""
    if output.exists():
        shutil.rmtree(output)
    output.mkdir(parents=True)


class OperationsAnalyticsRunner:
    """Prepare materials, run a headless analyst, ingest and clean up."""

    def __init__(
        self,
        engine: Any,
        store: OperationsAnalyticsStore,
        *,
        source_workspace: Path | None = None,
        prompt_path: Path = ANALYST_PROMPT_PATH,
        timeout_seconds: float = 30 * 60,
    ) -> None:
        self.engine = engine
        self.store = store
        self.source_workspace = Path(source_workspace) if source_workspace is not None else store.db_path.parent
        self.prompt_path = Path(prompt_path)
        self.timeout_seconds = timeout_seconds

    async def __call__(self, batch_id: str, analyst_user_id: str) -> None:
        batch = await asyncio.to_thread(self.store.get_batch, batch_id)
        if batch is None:
            raise KeyError(batch_id)
        analyst_user_id = analyst_user_id.strip()
        if not analyst_user_id:
            reason = f"运营分析批次 {batch_id} 无法获取分析智能体身份，未找到可用管理员访问令牌"
            logger.error(reason)
            raise RuntimeError(reason)
        source = await asyncio.to_thread(self.source_workspace.resolve)
        temp_parent = source / ".operations-analytics"
        session_id = f"ops-analytics-{batch_id}"
        output = temp_parent / session_id
        ticket = new_ticket(session_id)
        owner = f"analytics:{batch_id}"
        settlement_status, settlement_error = "failed", None
        business_error: BaseException | None = None
        raw: str | None = None
        submitted_path: Path | None = None
        runtime = self.engine._execution_runtime
        manager = self.engine._session_manager
        registered = False
        provider = None
        def prepare(batch_started_at: datetime) -> tuple[dict[str, Any], str]:
            # Keep SQL, filesystem and the synchronous runner history facade
            # together off-loop. Cancellation waits for this unit before cleanup.
            nonlocal registered, provider
            _reset_output_dir(output)
            provider = self.engine.create_temporary_sandbox_provider(output, session_id)
            runtime.register_sandbox_provider(session_id, provider)
            registered = True
            since = None
            if str(batch.trigger_type) == "daily":
                prior = self.store.latest_successful_batch()
                if prior is not None:
                    since = datetime.fromisoformat(str(prior.started_at))
            selected_ids = self.store.select_session_ids(
                trigger_type=str(batch.trigger_type),
                since=since,
                now=batch_started_at,
                start=datetime.fromisoformat(str(getattr(batch, "analysis_start", None))) if getattr(batch, "analysis_start", None) else None,
                end=datetime.fromisoformat(str(getattr(batch, "analysis_end", None))) if getattr(batch, "analysis_end", None) else None,
            )
            preparation = prepare_workspace(
                source,
                output,
                labels=self.store.existing_tags(),
                session_ids=selected_ids,
            )
            self.store.record_failure_events(
                batch_id,
                [
                    {
                        "session_id": failure.session_id,
                        "occurred_at": failure.timestamp,
                        "command": failure.command,
                        "exit_code": failure.exit_code,
                        "error_summary": failure.output_summary,
                    }
                    for scan in preparation.scans
                    for failure in scan.failures
                ],
            )
            manager.create_session(
                session_id,
                "运营分析批次",
                user_id=analyst_user_id,
                model=self.engine.model,
                is_headless=True,
                # SessionManager stores a host path for the execution runtime;
                # the provider maps it to its container-visible cwd.
                workspace_path=str(output),
                materialize_workspace=False,
                ba_version=None,
                sandbox_version=None,
            )
            resolve_api_key = getattr(runtime, "_resolve_session_api_key", None)
            if callable(resolve_api_key):
                profile = self.engine.resolve_model_profile(self.engine.model)
                if (
                    getattr(profile, "model_auth_mode", None) == "current_user"
                    and not resolve_api_key(session_id)
                ):
                    reason = (
                        f"运营分析批次 {batch_id} 的管理员 {analyst_user_id} 没有可用模型访问令牌"
                    )
                    logger.error(reason)
                    raise RuntimeError(reason)

            descriptor = {"type": "operations_analytics", "params": {
                "output_dir": str(output), "container_dir": provider.CONTAINER_SESSION_DIR,
            }}
            headless_validators.save(manager, session_id, descriptor)

            return descriptor, load_analyst_prompt(self.prompt_path)

        try:
            batch_started_at = datetime.fromisoformat(str(batch.started_at))
            descriptor, prompt = await run_sync_cancellation_safe(prepare, batch_started_at)
            result = None
            submitted_arguments = None
            try:
                result = await self.engine.chat(
                    session_id, prompt, headless=True, start_reason="background",
                    output_schema=ANALYST_OUTPUT_SCHEMA,
                    run_owner=owner, run_id=ticket.run_id,
                    run_timeout=self.timeout_seconds,
                )
            except RunTimeout as exc:
                submitted_arguments = exc.submitted_arguments
                if submitted_arguments is None:
                    raise
                logger.warning("operations analytics timed out after submitting result: %s", batch_id)
            submitted_path = await operations_result_path(
                descriptor=descriptor, result=result, submitted_arguments=submitted_arguments,
                started_at=batch_started_at.timestamp(),
            )
            raw = await run_sync_cancellation_safe(submitted_path.read_text, encoding="utf-8")
            settlement_status = "completed"
        except asyncio.CancelledError as exc:
            business_error = exc
            settlement_status, settlement_error = "interrupted", "scheduler stopped"
            raise
        except Exception as exc:
            business_error = exc
            settlement_error = str(exc)
            raise
        finally:
            parse_errors: list[str] = []

            def settle(conn, _owner, _ticket):
                status, error = settlement_status, settlement_error
                if raw is not None:
                    parsed = self.store.ingest_yaml(
                        batch_id, raw, source_path=submitted_path, connection=conn,
                    )
                    if parsed.fatal_error:
                        status, error = "failed", parsed.fatal_error
                        parse_errors.append(error)
                self.store.finish_batch_in_transaction(conn, batch_id, status=status, error=error)

            async def cleanup() -> None:
                if registered:
                    assert provider is not None
                    runtime.clear_sandbox_provider(session_id)
                    try:
                        await runtime.drop_session_async(session_id)
                    finally:
                        try:
                            # The callback worker may own the only cached runtime.
                            # The original provider also discovers its exact batch
                            # container before releasing the prepared files.
                            await provider.stop()
                        finally:
                            try:
                                await asyncio.to_thread(manager.delete_session, session_id)
                            finally:
                                await asyncio.to_thread(shutil.rmtree, output, ignore_errors=True)

            try:
                try:
                    await run_async_cancellation_safe(settle_owned_run(self.engine, ticket, owner, settle))
                finally:
                    # One owner drains the whole sequence. Re-raising cancel
                    # between individual steps would skip the remaining cleanup.
                    await run_async_cancellation_safe(cleanup())
            except (Exception, asyncio.CancelledError):
                if business_error is None:
                    raise
                logger.exception("operations analytics cleanup failed while preserving the business error: %s", batch_id)
            if parse_errors:
                raise RuntimeError(parse_errors[0])

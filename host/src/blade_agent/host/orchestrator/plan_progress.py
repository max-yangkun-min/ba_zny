"""Plan progress tracking utilities for executing mode."""

from __future__ import annotations

import asyncio
import importlib
import json
import logging
from pathlib import Path
from typing import Any, Callable

import yaml

from blade_agent.core.events import EventHandler, emit
from blade_agent.core.protocols.llm import LLMClient
from blade_agent.core.runtime.types import LLMRequestConfig, ToolSpec

from .tasks import plan_data_to_tasks

PlanTrackerClientFactory = Callable[[Any], LLMClient]

logger = logging.getLogger(__name__)

PLAN_TRACKER_SYSTEM_PROMPT = """
你是 plan 进度追踪器。根据工具执行结果，判断 plan 中哪些 step 的状态发生了变化。

状态定义：
- pending: 尚未开始
- running: 正在进行中（有相关操作但未完成）
- done: 已完成
- failed: 执行失败

判断规则：
- 只报告状态发生变化的 step，无变化则传空数组
- 一个 step 的所有子 step 都 done 时，父 step 也应标记为 done
- 如果工具执行失败且与某个 step 直接相关，标记该 step 为 failed
- running 表示有相关操作在进行但尚未完成（如文件创建了一半、API 只实现了部分端点）

调用 update_plan_status 工具返回你的判断。
""".strip()

PLAN_TRACKER_FINALIZE_PROMPT = """
当前 Plan：
{plan_yaml}

智能体已完成本轮对话。请根据当前状态做最终判断：
- running 状态的 step 如果实际已完成，更新为 done
- 如果所有子 step 已完成，父 step 也应标记为 done
调用 update_plan_status 工具返回。
""".strip()

PLAN_STATUS_TOOL = ToolSpec(
    name="update_plan_status",
    display_name="更新计划状态",
    description="更新 plan 中 step 的执行状态",
    parameters={
        "type": "object",
        "properties": {
            "updates": {
                "type": "array",
                "description": "状态发生变化的 step 列表。没有变化时传空数组",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": {
                            "type": "string",
                            "description": "step 的 id（如 '1', '1.1', '2.3'）",
                        },
                        "status": {
                            "type": "string",
                            "enum": ["pending", "running", "done", "failed"],
                        },
                    },
                    "required": ["id", "status"],
                },
            }
        },
        "required": ["updates"],
    },
)

_VALID_STATUSES = {"pending", "running", "done", "failed"}


class PlanProgressTracker:
    """Track and persist plan step status updates from tool execution outcomes."""

    PRIORITY_TOOLS = {"RunSkillTool", "Agent", "Write", "Edit"}

    def __init__(
        self,
        plan_yaml_path: Path,
        profile: Any,
        event_handler: EventHandler,
        session_id: str,
        *,
        llm_factory: PlanTrackerClientFactory | None = None,
        history_store: Any | None = None,
    ) -> None:
        self._plan_yaml_path = plan_yaml_path
        self._profile = profile
        self._event_handler = event_handler
        self._session_id = session_id
        self._llm_factory = llm_factory
        self._history_store = history_store
        self._other_tool_counter = 0
        self._lock = asyncio.Lock()
        self._pending_task: asyncio.Task | None = None

    def should_trigger(self, tool_name: str) -> bool:
        if not self._plan_yaml_path.exists():
            return False
        if tool_name in self.PRIORITY_TOOLS:
            return True
        self._other_tool_counter += 1
        if self._other_tool_counter >= 3:
            self._other_tool_counter = 0
            return True
        return False

    async def _call_llm(
        self,
        user_content: str,
    ) -> dict[str, Any]:
        if self._profile is None:
            return {}
        llm = self._build_llm_client()
        if llm is None:
            return {}
        messages = [
            {"role": "system", "content": PLAN_TRACKER_SYSTEM_PROMPT},
            {"role": "user", "content": user_content},
        ]
        result = await llm.complete(
            messages,
            tools=[
                {
                    "type": "function",
                    "function": {
                        "name": PLAN_STATUS_TOOL.name,
                        "description": PLAN_STATUS_TOOL.description,
                        "parameters": PLAN_STATUS_TOOL.parameters,
                    },
                }
            ],
            config=LLMRequestConfig(model=self._profile.model),
        )
        tool_calls = result.get("tool_calls", [])
        if not tool_calls:
            return {}
        tool_call = tool_calls[0]
        arguments = tool_call.get("function", {}).get("arguments", "")
        if not arguments:
            return {}
        return json.loads(arguments)

    def _build_llm_client(self) -> LLMClient | None:
        if self._llm_factory is not None:
            return self._llm_factory(self._profile)
        try:
            llm_module = importlib.import_module("blade_agent.host.llm")
        except ModuleNotFoundError:
            logger.warning(
                "plan progress tracker unavailable: blade-agent-host is not installed",
            )
            return None
        OpenAICompatLLMClient = getattr(llm_module, "OpenAICompatLLMClient", None)
        if OpenAICompatLLMClient is None:
            logger.warning(
                "plan progress tracker unavailable: blade_agent.host.llm.OpenAICompatLLMClient is missing",
            )
            return None
        return OpenAICompatLLMClient(self._profile)

    async def update_status(self, tool_name: str, tool_input: Any, tool_result: Any) -> None:
        try:
            async with self._lock:
                plan_data, plan_text = self._read_plan()
                if not isinstance(plan_data, dict):
                    return

                tool_input_text = self._to_text(tool_input)[:500]
                tool_result_text = self._to_text(tool_result)[:2000]
                user_content = (
                    f"当前 Plan：\n{plan_text}\n\n"
                    f"刚执行的工具：{tool_name}\n"
                    f"工具参数：{tool_input_text}\n"
                    f"工具结果：{tool_result_text}"
                )
                updates_payload = await self._call_llm(user_content)
                updates = self._parse_updates(updates_payload)
                if not updates:
                    return

                applied = self._apply_updates(plan_data, updates)
                if not applied:
                    return

                self._write_plan_atomic(plan_data)
                self._persist_status_update(applied, plan_data)
                self._emit_status_update(applied, plan_data)
        except Exception:
            logger.warning("plan progress update failed", exc_info=True)

    async def finalize(self) -> None:
        if self._pending_task and not self._pending_task.done():
            await self._pending_task

        try:
            async with self._lock:
                plan_data, plan_text = self._read_plan()
                if not isinstance(plan_data, dict):
                    return

                updates_payload = await self._call_llm(
                    PLAN_TRACKER_FINALIZE_PROMPT.format(plan_yaml=plan_text),
                )
                updates = self._parse_updates(updates_payload)
                if not updates:
                    return

                applied = self._apply_updates(plan_data, updates)
                if not applied:
                    return

                self._write_plan_atomic(plan_data)
                self._persist_status_update(applied, plan_data)
                self._emit_status_update(applied, plan_data)
        except Exception:
            logger.warning("plan progress finalize failed", exc_info=True)

    def schedule_update(self, tool_name: str, tool_input: Any, tool_result: Any) -> None:
        self._pending_task = asyncio.create_task(
            self.update_status(tool_name, tool_input, tool_result)
        )

    def _read_plan(self) -> tuple[dict[str, Any] | None, str]:
        if not self._plan_yaml_path.exists():
            return None, ""
        text = self._plan_yaml_path.read_text(encoding="utf-8")
        data = yaml.safe_load(text) or {}
        if not isinstance(data, dict):
            return None, text
        return data, text

    def _write_plan_atomic(self, plan_data: dict[str, Any]) -> None:
        tmp_path = self._plan_yaml_path.with_name(f"{self._plan_yaml_path.name}.tmp")
        with tmp_path.open("w", encoding="utf-8") as fh:
            yaml.safe_dump(
                plan_data,
                fh,
                allow_unicode=True,
                sort_keys=False,
            )
        tmp_path.replace(self._plan_yaml_path)

    @staticmethod
    def _to_text(value: Any) -> str:
        if isinstance(value, str):
            return value
        return json.dumps(value, ensure_ascii=False, default=str)

    def _parse_updates(self, payload: dict[str, Any]) -> dict[str, str]:
        updates: dict[str, str] = {}
        raw_updates = payload.get("updates")
        if not isinstance(raw_updates, list):
            return {}

        for item in raw_updates:
            if not isinstance(item, dict):
                continue
            step_id = item.get("id")
            status = item.get("status")
            if not isinstance(step_id, str) or not isinstance(status, str):
                continue
            if status not in _VALID_STATUSES:
                continue
            updates[step_id] = status
        return updates

    def _apply_updates(
        self, plan_data: dict[str, Any], updates: dict[str, str]
    ) -> dict[str, str]:
        if not isinstance(plan_data.get("steps"), list):
            return {}
        steps = self._index_steps(plan_data["steps"], {})
        applied: dict[str, str] = {}
        for step_id, status in updates.items():
            step = steps.get(step_id)
            if step is None:
                logger.warning("plan progress update skipped: missing step id=%s", step_id)
                continue
            if step.get("status") == status:
                continue
            step["status"] = status
            applied[step_id] = status
        return applied

    def _emit_status_update(
        self, statuses: dict[str, str], plan_data: dict[str, Any]
    ) -> None:
        updated_plan_text = yaml.safe_dump(
            plan_data,
            allow_unicode=True,
            sort_keys=False,
        )
        emit(
            self._event_handler,
            "plan:status:update",
            self._session_id,
            statuses=statuses,
            plan_yaml=updated_plan_text,
        )
        emit(
            self._event_handler,
            "task:updated",
            self._session_id,
            tasks=plan_data_to_tasks(plan_data),
        )

    def _persist_status_update(
        self, statuses: dict[str, str], plan_data: dict[str, Any]
    ) -> None:
        if self._history_store is None:
            return
        updated_plan_text = yaml.safe_dump(
            plan_data,
            allow_unicode=True,
            sort_keys=False,
        )
        self._history_store.append(
            {
                "kind": "plan_status",
                "loop_name": "root",
                "data": {
                    "plan_yaml": updated_plan_text,
                    "statuses": dict(statuses),
                },
            }
        )

    def _index_steps(
        self,
        steps: list[Any],
        index: dict[str, dict[str, Any]],
    ) -> dict[str, dict[str, Any]]:
        for step in steps:
            if not isinstance(step, dict):
                continue
            step_id = step.get("id")
            if isinstance(step_id, str):
                index[step_id] = step
            children = step.get("children")
            if isinstance(children, list):
                self._index_steps(children, index)
        return index

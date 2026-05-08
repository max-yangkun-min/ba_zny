"""Autotune runner built on top of the host Engine API."""

from __future__ import annotations

import argparse
import asyncio
import json
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
import sys
import time
from typing import Any

from blade_agent.core.events import Event, EventHandler

from .engine import Engine
from .llm import EngineConfig

_AUTO_ANSWER = "按照当前情况自行决定"
_TOOL_RESULT_LIMIT = 500
_STALE_POLL_SECONDS = 30
_STALE_TIMEOUT_SECONDS = 120
_SPEAKER_WIDTH = 12
_FILE_REF_PREFIX = "__FILE__:"


@dataclass
class _LoopStats:
    description: str = ""
    turns: int = 0
    run_skill_tools: int = 0
    ask_user: int = 0
    agent_id: str = ""
    status: str = ""


class AutotuneEventHandler(EventHandler):
    """Human-readable log writer for autotune runs."""

    def __init__(
        self,
        log_path: Path,
        engine: Engine,
        session_id: str,
        expected_tools: int = 0,
    ) -> None:
        self._expected_tools_override = expected_tools
        self._log_path = Path(log_path)
        self._log_path.parent.mkdir(parents=True, exist_ok=True)
        self._log = self._log_path.open("w", encoding="utf-8", buffering=1)
        self._engine = engine
        self._session_id = session_id
        self._start_time = time.monotonic()
        self._last_event_time = self._start_time
        self._last_event_desc = "启动"
        self._last_event_actor = "root"
        self._stall_file = self._log_path.with_suffix(".stall")
        if self._stall_file.exists():
            self._stall_file.unlink()
        self._stall_task: asyncio.Task[None] | None = None
        self._running = False
        self._thinking_buffer: dict[str, list[str]] = {}
        self._content_buffer: dict[str, list[str]] = {}
        self._loop_stats: dict[str, _LoopStats] = {"root": _LoopStats()}
        self._available_tools: set[str] = set()
        self._called_tools: set[str] = set()
        self._saw_chat_end = False
        self._logged_root_content = False

    def start(self) -> None:
        if self._running:
            return
        self._running = True
        self._stall_task = asyncio.create_task(self._stall_watchdog())

    async def close(self) -> None:
        self._flush_all_buffers()
        self._running = False
        if self._stall_task is not None:
            self._stall_task.cancel()
            try:
                await self._stall_task
            except asyncio.CancelledError:
                pass
        if self._stall_file.exists():
            self._stall_file.unlink()
        self._log.close()

    @property
    def saw_chat_end(self) -> bool:
        return self._saw_chat_end

    @property
    def logged_root_content(self) -> bool:
        return self._logged_root_content

    def log_prompt(self, prompt: str) -> None:
        self._write_block("root", "📝 prompt: ", prompt)

    def log_root_result(self, text: str) -> None:
        if not text:
            return
        self._logged_root_content = True
        self._write_block("root", "📤 result: ", text)

    def log_done(self) -> None:
        self._write_line("root", "✅ 全部完成")

    def on_event(self, event: Event) -> None:
        now = time.monotonic()
        if self._stall_file.exists():
            self._stall_file.unlink()
            self._write_line("root", "⚠️ [RESUMED] 事件恢复")

        self._last_event_time = now
        self._last_event_actor = self._actor_label(event)
        self._last_event_desc = self._event_description(event)

        payload = event.payload
        event_type = event.type

        if event_type == "llm:thinking:delta":
            loop_name = payload.get("loop_name", "root") or "root"
            text = self._stringify(payload.get("content"))
            if text:
                self._thinking_buffer.setdefault(loop_name, []).append(text)
            return

        if event_type == "llm:content:delta":
            loop_name = payload.get("loop_name", "root") or "root"
            text = self._stringify(payload.get("content"))
            if text:
                self._content_buffer.setdefault(loop_name, []).append(text)
            return

        if event_type == "llm:content:done":
            return

        if event_type == "agent:start":
            self._handle_agent_start(event)
            return

        if event_type == "agent:end":
            self._handle_agent_end(event)
            return

        if event_type == "agent:ask_user":
            self._handle_ask_user(event)
            return

        if event_type == "llm:response:done":
            self._handle_llm_response_done(event)
            return

        if event_type == "tool:result:done":
            self._handle_tool_result_done(event)
            return

        if event_type == "chat:end":
            self._saw_chat_end = True
            status = str(payload.get("status", "completed"))
            if status == "completed":
                self._write_line("root", "✅ 全部完成")
            elif status == "interrupted":
                self._write_line("root", "❌ 执行中断")
            elif status == "waiting_for_input":
                self._write_line("root", "⏸️ 等待输入")
            return

        if event_type == "system:error":
            message = self._stringify(payload.get("message"))
            if message:
                self._write_block(self._actor_label(event), "❌ error: ", message)

    def write_coverage_summary(self, result: dict[str, Any]) -> None:
        subagent_stats = result.get("subagent_stats", [])
        failed = sum(1 for item in subagent_stats if item.get("status") == "failed")
        completed = sum(
            1 for item in subagent_stats if item.get("status") == "completed"
        )
        self._log.write("\n================== 覆盖率报告 ==================\n")
        self._log.write(
            f"唯一工具函数: {result['unique_tools']}/{result['expected_tools']} = "
            f"{result['coverage_pct']:.0f}%\n"
        )
        line = f"子智能体: {len(subagent_stats)} 个"
        if subagent_stats and completed == len(subagent_stats):
            line += " (全部成功)"
        elif failed:
            line += f" ({failed} 失败)"
        self._log.write(f"{line}\n")
        self._log.write(f"总耗时: {self._format_duration(int(result['duration_s']))}\n")
        if subagent_stats:
            self._log.write("\n--- 子智能体详情 ---\n")
            for s in subagent_stats:
                step = s.get("step", "?")
                run_tools = s.get("RunSkillTool", 0)
                turns = s.get("assistant_turns", 0)
                skills = s.get("skills_read", 0)
                ask = s.get("ask_user", 0)
                warn = " ⚠️ AskUser!" if ask else ""
                self._log.write(
                    f"  {step:8s} | RunSkillTool:{run_tools:3d}"
                    f" | skills:{skills:2d} | turns:{turns:3d}{warn}\n"
                )
        missing = result.get("missing_tools", [])
        self._log.write(f"\n缺失函数 ({len(missing)}):\n")
        for name in missing:
            self._log.write(f"  - {name}\n")
        self._log.write(f"结果已写入: {result['result_path']}\n")
        self._log.flush()

    def generate_report(self) -> dict[str, Any]:
        history_dir = self._engine.session_manager.history_dir(self._session_id)
        agent_dir = self._engine.session_manager.agent_meta_dir(self._session_id)
        extracted = self._extract_session_coverage(history_dir)

        available_tools = extracted["available_tools"] or set(self._available_tools)
        called_tools = extracted["called_tools"] or set(self._called_tools)
        expected_tools = (
            self._expected_tools_override
            if self._expected_tools_override > 0
            else len(available_tools)
        )
        coverage_pct = (
            (len(called_tools) / expected_tools * 100) if expected_tools else 0.0
        )
        missing_tools = (
            sorted(available_tools - called_tools) if available_tools else []
        )

        subagent_stats: list[dict[str, Any]] = []
        for item in extracted["subagent_stats"]:
            # Try matching by label, agent_id, or file stem against _loop_stats keys
            runtime = None
            for candidate in [
                item.get("label", ""),
                item.get("file", ""),
                item.get("agent_id", ""),
            ]:
                if candidate and candidate in self._loop_stats:
                    runtime = self._loop_stats[candidate]
                    break
            # Also try matching loop_name keys that contain the agent_id
            if not runtime and item.get("agent_id"):
                aid = item["agent_id"]
                for k, v in self._loop_stats.items():
                    if aid in k:
                        runtime = v
                        break
            if runtime:
                if runtime.description and not item.get("step"):
                    item["step"] = runtime.description
                if runtime.status:
                    item["status"] = runtime.status
            subagent_stats.append(item)

        result_path = agent_dir / "autotune_result.json"
        result = {
            "session_id": self._session_id,
            "unique_tools": len(called_tools),
            "expected_tools": expected_tools,
            "coverage_pct": round(coverage_pct, 1),
            "missing_tools": missing_tools,
            "subagent_stats": subagent_stats,
            "duration_s": int(time.monotonic() - self._start_time),
            "result_path": str(result_path),
        }
        result_path.parent.mkdir(parents=True, exist_ok=True)
        result_path.write_text(
            json.dumps(result, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        self.write_coverage_summary(result)
        return result

    async def _stall_watchdog(self) -> None:
        try:
            while self._running:
                await asyncio.sleep(_STALE_POLL_SECONDS)
                elapsed = time.monotonic() - self._last_event_time
                if elapsed <= _STALE_TIMEOUT_SECONDS or self._stall_file.exists():
                    continue
                self._stall_file.write_text(
                    json.dumps(
                        {
                            "elapsed": int(elapsed),
                            "last_event": self._last_event_desc,
                            "timestamp": datetime.now().isoformat(),
                        },
                        ensure_ascii=False,
                    ),
                    encoding="utf-8",
                )
                self._write_line(
                    self._last_event_actor,
                    f"⚠️ [STALL] {int(elapsed)}秒无事件。最后事件: {self._last_event_desc}",
                )
        except asyncio.CancelledError:
            raise

    def _handle_agent_start(self, event: Event) -> None:
        payload = event.payload
        loop_name = payload.get("loop_name", "root") or "root"
        stats = self._loop_stats.setdefault(loop_name, _LoopStats())
        stats.description = self._agent_description(payload)
        self._write_line(
            self._loop_name_to_label(loop_name), f"🚀 子智能体启动: {stats.description}"
        )

    def _handle_agent_end(self, event: Event) -> None:
        payload = event.payload
        loop_name = payload.get("loop_name", "root") or "root"
        label = self._loop_name_to_label(loop_name)
        stats = self._loop_stats.setdefault(loop_name, _LoopStats())
        description = self._agent_description(payload) or stats.description or label
        duration_s = int(round(int(payload.get("duration_ms", 0)) / 1000))
        error = payload.get("error")
        if error:
            stats.status = "failed"
            self._write_block(
                label,
                "❌ 子智能体失败: ",
                f"{description} ({duration_s}s): {self._stringify(error)}",
            )
            return
        stats.status = "completed"
        self._write_line(
            label,
            (
                f"✅ 子智能体完成: {description} "
                f"({stats.run_skill_tools} RunSkillTool, {stats.turns} turns, {duration_s}s)"
            ),
        )

    def _handle_ask_user(self, event: Event) -> None:
        payload = event.payload
        loop_name = payload.get("loop_name", "root") or "root"
        label = self._loop_name_to_label(loop_name)
        stats = self._loop_stats.setdefault(loop_name, _LoopStats())
        stats.ask_user += 1
        question = self._format_questions(payload.get("question"))
        self._write_block(label, "❓ 子智能体提问: ", question)
        self._write_line("autotune", f"💬 自动回答: {_AUTO_ANSWER}")
        agent_id = self._stringify(payload.get("agent_id"))
        if agent_id:
            self._engine.answer_agent_question(self._session_id, agent_id, _AUTO_ANSWER)

    def _handle_llm_response_done(self, event: Event) -> None:
        payload = event.payload
        loop_name = payload.get("loop_name", "root") or "root"
        label = self._loop_name_to_label(loop_name)
        stats = self._loop_stats.setdefault(loop_name, _LoopStats())
        stats.turns += 1

        thinking = "".join(self._thinking_buffer.pop(loop_name, []))
        if not thinking:
            thinking = self._stringify(payload.get("reasoning"))
        if thinking:
            self._write_block(label, "💭 thinking: ", thinking)

        content = "".join(self._content_buffer.pop(loop_name, []))
        if not content:
            content = self._stringify(payload.get("content"))
        if content:
            if label == "root":
                self._logged_root_content = True
            self._write_block(label, "📝 content: ", content)

        for tool_call in payload.get("tool_calls", []) or []:
            function = tool_call.get("function", {})
            tool_name = self._stringify(function.get("name"))
            if not tool_name:
                continue
            arguments = self._format_tool_arguments(function.get("arguments"))
            self._write_line(label, f"🔧 {tool_name}({arguments})")

    def _handle_tool_result_done(self, event: Event) -> None:
        payload = event.payload
        loop_name = payload.get("loop_name", "root") or "root"
        label = self._loop_name_to_label(loop_name)
        function_name = self._stringify(payload.get("function", {}).get("name"))
        content = self._stringify(payload.get("content"))
        skill_origin = payload.get("skill_origin")
        self._collect_coverage(function_name, content, skill_origin)
        if function_name == "RunSkillTool" or isinstance(skill_origin, dict):
            stats = self._loop_stats.setdefault(loop_name, _LoopStats())
            stats.run_skill_tools += 1
        self._write_block(label, "📤 result: ", self._truncate_tool_result(content))

    def _flush_all_buffers(self) -> None:
        for loop_name in list(self._thinking_buffer):
            thinking = "".join(self._thinking_buffer.pop(loop_name, []))
            if thinking:
                self._write_block(
                    self._loop_name_to_label(loop_name), "💭 thinking: ", thinking
                )
        for loop_name in list(self._content_buffer):
            content = "".join(self._content_buffer.pop(loop_name, []))
            if content:
                if self._loop_name_to_label(loop_name) == "root":
                    self._logged_root_content = True
                self._write_block(
                    self._loop_name_to_label(loop_name), "📝 content: ", content
                )

    def _collect_coverage(
        self,
        function_name: str,
        content: str,
        skill_origin: Any = None,
    ) -> None:
        if not content:
            return
        data = self._parse_json(content)
        if isinstance(skill_origin, dict):
            if self._is_failed_skill_tool_payload(data):
                return
            tool_name = self._stringify(skill_origin.get("tool_name")) or function_name
            if tool_name:
                self._called_tools.add(tool_name)
        elif function_name == "RunSkillTool":
            if self._is_failed_skill_tool_payload(data):
                return  # Exclude failed calls
            tool_name = self._stringify(data.get("tool_name") if isinstance(data, dict) else None)
            if tool_name:
                self._called_tools.add(tool_name)
        elif function_name == "ListSkillTools" and isinstance(data, dict):
            for tool in data.get("tools", []) or []:
                name = self._stringify(tool.get("name"))
                if name:
                    self._available_tools.add(name)

    def _extract_session_coverage(self, history_dir: Path) -> dict[str, Any]:
        files = [history_dir / "session.jsonl"]
        subagents_dir = history_dir / "subagents"
        if subagents_dir.exists():
            files.extend(sorted(subagents_dir.glob("agent-*.jsonl")))

        called_tools: set[str] = set()
        available_tools: set[str] = set()
        subagent_stats: list[dict[str, Any]] = []

        for jsonl_file in files:
            if not jsonl_file.exists():
                continue

            is_root = jsonl_file.name == "session.jsonl"
            call_map: dict[str, tuple[str, dict[str, Any]]] = {}
            file_called_tools: set[str] = set()
            file_available_tools: set[str] = set()
            file_skills_read: set[str] = set()
            file_tools_listed: set[str] = set()
            assistant_turns = 0
            ask_user = 0
            step_name = ""
            agent_id = ""
            skill_name = ""

            for raw_line in jsonl_file.read_text(encoding="utf-8").splitlines():
                if not raw_line.strip():
                    continue
                entry = json.loads(raw_line)
                kind = entry.get("kind")

                if kind == "session_header":
                    agent_id = self._stringify(entry.get("agent_id"))
                    skill_name = self._stringify(entry.get("skill_name"))
                    continue

                if kind != "message":
                    continue

                message = entry.get("message", {})
                role = message.get("role")

                if role == "user" and not step_name:
                    step_name = self._detect_step_name(message.get("content"))

                if role == "assistant":
                    assistant_turns += 1
                    for tool_call in message.get("tool_calls", []) or []:
                        function = tool_call.get("function", {})
                        name = self._stringify(function.get("name"))
                        parsed_args = self._parse_json(function.get("arguments"))
                        arguments = parsed_args if isinstance(parsed_args, dict) else {}
                        call_map[tool_call.get("id", "")] = (name, arguments)
                        if name == "GetSkillContent":
                            skill = self._stringify(arguments.get("skill_name"))
                            if skill:
                                file_skills_read.add(skill)
                        elif name == "ListSkillTools":
                            skill_id = self._stringify(arguments.get("skill_id"))
                            if skill_id:
                                file_tools_listed.add(skill_id)
                        elif name == "AskUserQuestion":
                            ask_user += 1
                    continue

                if role != "tool":
                    continue

                tool_call_id = self._stringify(message.get("tool_call_id"))
                function_name, arguments = call_map.get(tool_call_id, ("", {}))
                content = self._read_tool_content(history_dir, message.get("content"))
                data = self._parse_json(content)
                skill_origin = message.get("_skill_origin")

                if isinstance(skill_origin, dict):
                    if self._is_failed_skill_tool_payload(data):
                        continue
                    tool_name = self._stringify(skill_origin.get("tool_name")) or function_name
                    if tool_name:
                        called_tools.add(tool_name)
                        file_called_tools.add(tool_name)
                elif function_name == "RunSkillTool":
                    # Exclude failed calls from coverage
                    if self._is_failed_skill_tool_payload(data):
                        continue
                    tool_name = self._stringify(arguments.get("tool_name"))
                    if not tool_name and isinstance(data, dict):
                        tool_name = self._stringify(data.get("tool_name"))
                    if tool_name:
                        called_tools.add(tool_name)
                        file_called_tools.add(tool_name)
                elif function_name == "ListSkillTools" and isinstance(data, dict):
                    for tool in data.get("tools", []) or []:
                        name = self._stringify(tool.get("name"))
                        if name:
                            available_tools.add(name)
                            file_available_tools.add(name)

            if not is_root:
                label = (
                    f"agent:{agent_id[-6:]}"
                    if agent_id
                    else self._loop_name_to_label(jsonl_file.stem)
                )
                subagent_stats.append(
                    {
                        "label": label,
                        "file": jsonl_file.stem,
                        "agent_id": agent_id,
                        "skill_name": skill_name,
                        "step": step_name,
                        "RunSkillTool": len(file_called_tools),
                        "available_tools": len(file_available_tools),
                        "skills_read": len(file_skills_read),
                        "tools_listed": len(file_tools_listed),
                        "assistant_turns": assistant_turns,
                        "ask_user": ask_user,
                    }
                )

        return {
            "called_tools": called_tools,
            "available_tools": available_tools,
            "subagent_stats": subagent_stats,
        }

    @staticmethod
    def _is_failed_skill_tool_payload(data: Any) -> bool:
        return isinstance(data, dict) and (
            "error" in data
            or (
                isinstance(data.get("result"), dict)
                and "error" in data["result"]
            )
        )

    def _read_tool_content(self, history_dir: Path, content: Any) -> str:
        text = self._stringify(content)
        if not text.startswith(_FILE_REF_PREFIX):
            return text
        filename = text[len(_FILE_REF_PREFIX) :]
        path = history_dir / "tool-results" / filename
        if path.exists():
            return path.read_text(encoding="utf-8")
        return text

    def _write_line(self, speaker: str, text: str) -> None:
        speaker_field = f"[{speaker}]".ljust(_SPEAKER_WIDTH)
        self._log.write(f"{self._time_prefix()} {speaker_field} {text}\n")
        self._log.flush()

    def _write_block(self, speaker: str, header: str, content: str) -> None:
        normalized = content.replace("\r\n", "\n")
        lines = normalized.split("\n") if normalized else [""]
        prefix = f"{self._time_prefix()} {f'[{speaker}]'.ljust(_SPEAKER_WIDTH)} "
        continuation = " " * (len(prefix) + len(header))
        first = lines[0] if lines else ""
        self._log.write(f"{prefix}{header}{first}\n")
        for line in lines[1:]:
            self._log.write(f"{continuation}{line}\n")
        self._log.flush()

    def _time_prefix(self) -> str:
        elapsed = int(time.monotonic() - self._start_time)
        minutes, seconds = divmod(elapsed, 60)
        return f"[{minutes:02d}:{seconds:02d}]"

    def _loop_name_to_label(self, loop_name: str) -> str:
        if not loop_name or loop_name == "root":
            return "root"
        return f"agent:{loop_name.rsplit(':', 1)[-1][:6]}"

    def _actor_label(self, event: Event) -> str:
        payload = event.payload
        if event.type == "chat:end":
            return "root"
        if event.type == "agent:ask_user":
            return self._loop_name_to_label(payload.get("loop_name", "root") or "root")
        loop_name = payload.get("loop_name")
        if isinstance(loop_name, str) and loop_name:
            return self._loop_name_to_label(loop_name)
        return "root"

    def _event_description(self, event: Event) -> str:
        payload = event.payload
        if event.type == "tool:result:done":
            name = self._stringify(payload.get("function", {}).get("name"))
            if name:
                return f"tool:result:done ({name})"
        if event.type == "llm:response:done":
            tool_calls = payload.get("tool_calls", []) or []
            if tool_calls:
                names = [
                    self._stringify(tc.get("function", {}).get("name"))
                    for tc in tool_calls
                    if self._stringify(tc.get("function", {}).get("name"))
                ]
                if names:
                    return f"llm:response:done ({', '.join(names)})"
        if event.type == "agent:start":
            return f"agent:start ({self._agent_description(payload)})"
        if event.type == "agent:end":
            return f"agent:end ({self._agent_description(payload)})"
        return event.type

    def _agent_description(self, payload: dict[str, Any]) -> str:
        description = self._stringify(payload.get("description"))
        if description:
            return description
        prompt = self._stringify(payload.get("prompt"))
        if not prompt:
            skill_id = self._stringify(payload.get("skill_id"))
            return skill_id or "子智能体"
        normalized = prompt.replace("\r\n", "\n").strip()
        first_line = normalized.split("\n", 1)[0].strip()
        return first_line[:60] if len(first_line) > 60 else first_line

    def _format_tool_arguments(self, raw_arguments: Any) -> str:
        data = self._parse_json(raw_arguments)
        if not isinstance(data, dict):
            text = self._stringify(raw_arguments)
            return text or ""
        parts = [
            f"{key}={json.dumps(value, ensure_ascii=False)}"
            for key, value in data.items()
        ]
        return ", ".join(parts)

    def _format_questions(self, raw_question: Any) -> str:
        data = self._parse_json(raw_question)
        if not isinstance(data, dict):
            return self._stringify(raw_question)
        questions = data.get("questions")
        if not isinstance(questions, list) or not questions:
            return self._stringify(raw_question)
        formatted: list[str] = []
        for item in questions:
            if not isinstance(item, dict):
                continue
            question = self._stringify(item.get("question"))
            options = item.get("options")
            if isinstance(options, list) and options:
                labels = [
                    self._stringify(option.get("label"))
                    for option in options
                    if isinstance(option, dict) and self._stringify(option.get("label"))
                ]
                if labels:
                    question = f"{question} [选项: {' / '.join(labels)}]"
            if question:
                formatted.append(question)
        return "\n".join(formatted) if formatted else self._stringify(raw_question)

    def _truncate_tool_result(self, text: str) -> str:
        if len(text) <= _TOOL_RESULT_LIMIT:
            return text
        return f"{text[:_TOOL_RESULT_LIMIT]}...（截断500字）"

    def _format_duration(self, duration_s: int) -> str:
        minutes, seconds = divmod(duration_s, 60)
        return f"{minutes}m{seconds:02d}s"

    def _detect_step_name(self, content: Any) -> str:
        text = self._stringify(content)
        for keyword, label in (
            ("领会", "步骤一"),
            ("制定作战方案", "步骤二"),
            ("下定决心", "步骤三"),
            ("计划拟制", "步骤四"),
            ("临机调整", "步骤五"),
        ):
            if keyword in text:
                return label
        return ""

    def _parse_json(self, value: Any) -> dict[str, Any] | list[Any] | None:
        if isinstance(value, (dict, list)):
            return value
        if not isinstance(value, str):
            return None
        text = value.strip()
        if not text:
            return None
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            return None

    def _stringify(self, value: Any) -> str:
        if value is None:
            return ""
        if isinstance(value, str):
            return value
        if isinstance(value, (dict, list)):
            return json.dumps(value, ensure_ascii=False)
        return str(value)


def _read_prompt(prompt_arg: str) -> str:
    path = Path(prompt_arg)
    if path.is_file():
        return path.read_text(encoding="utf-8").strip()
    return prompt_arg


async def _run(args: argparse.Namespace) -> int:
    config = EngineConfig(**({"model": args.model} if args.model else {}))
    engine = Engine(
        skill_source_paths=[Path(args.skills)],
        workspace_path=Path(args.workspace),
        config=config,
        download_cache_path=Path(args.skills).resolve(),
    )

    if args.list_checkpoints:
        checkpoints = engine.list_checkpoints(args.session)
        print(json.dumps(checkpoints, ensure_ascii=False, indent=2))
        return 0

    prompt = _read_prompt(args.prompt)
    if args.session:
        session_id = args.session
        if engine.get_session(session_id) is None:
            raise ValueError(f"Session '{session_id}' not found")
        if args.checkpoint:
            await engine.rewind(session_id, args.checkpoint)
    else:
        session_id = engine.create_session(intent=prompt[:60])

    handler = AutotuneEventHandler(
        Path(args.log), engine, session_id, expected_tools=args.expected_tools
    )
    engine.set_event_handler(handler)
    handler.start()
    handler.log_prompt(prompt)

    try:
        response = await engine.chat(session_id, prompt)
        # Finalize deferred memory extraction
        pending_memory = engine.take_pending_memory_extraction(session_id)
        if pending_memory:
            try:
                await engine.finalize_pending_memory_extraction(session_id, pending_memory)
            except Exception:
                import logging
                logging.getLogger(__name__).exception("Memory extraction failed")
        if response.output and not handler.logged_root_content:
            handler.log_root_result(response.output)
        if not handler.saw_chat_end:
            handler.log_done()
        handler.generate_report()
        return 0
    finally:
        await handler.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Autotune runner")
    parser.add_argument("--prompt", help="用户 prompt（字符串或文件路径）")
    parser.add_argument("--log", default="logs/autotune.log", help="日志文件路径")
    parser.add_argument("--workspace", default="./workspace", help="工作区路径")
    parser.add_argument("--skills", default="./agent_env/skills", help="技能目录路径")
    parser.add_argument("--session", help="已有 session ID，用于续跑")
    parser.add_argument("--checkpoint", help="续跑前先 rewind 到指定 checkpoint")
    parser.add_argument(
        "--list-checkpoints",
        action="store_true",
        help="列出指定 session 的 checkpoints",
    )
    parser.add_argument("--model", default=None, help="覆盖 .env 中的模型")
    parser.add_argument(
        "--expected-tools",
        type=int,
        default=0,
        help="预期工具总数（用于覆盖率分母，0=自动检测）",
    )
    args = parser.parse_args()

    if args.list_checkpoints and not args.session:
        parser.error("--list-checkpoints 需要与 --session 一起使用")
    if args.checkpoint and not args.session:
        parser.error("--checkpoint 需要与 --session 一起使用")
    if not args.list_checkpoints and not args.prompt:
        parser.error("--prompt 为必填参数")

    try:
        raise SystemExit(asyncio.run(_run(args)))
    except KeyboardInterrupt:
        raise SystemExit(130) from None
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        raise SystemExit(1) from exc


if __name__ == "__main__":
    main()

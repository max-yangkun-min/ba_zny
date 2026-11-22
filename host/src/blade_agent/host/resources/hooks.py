"""Sandbox execution adapter for Go-validated SkillStart/SkillEnd hooks."""

from __future__ import annotations

import json
import shlex
from typing import Any

from blade_agent.core.hooks import HookEntry
from blade_agent.core.protocols.execution import CommandRunner

from .limits import LIMITS



_BIG_FIELDS = ("tool_result", "last_text", "tool_input", "message")


def _truncate_bytes(s: str, budget: int) -> str:
    """按 UTF-8 编码字节截断(多字节字符按字符边界丢弃),不是按字符数。"""
    return s.encode("utf-8")[:budget].decode("utf-8", "ignore") + "…(truncated)"


def bounded_payload(event: dict[str, Any]) -> str:
    """事件 JSON 封顶:返回值编码后必定 ≤ 上限,且必定是合法 JSON。

    大字段按编码字节(不是字符数——中文一个字符 3 字节)截尾,预算逐轮减半;
    仍不够就整个丢掉大字段。绝不做"最后硬切字符串"——那会产出非法 JSON。
    """
    limit = LIMITS.hook_payload_bytes
    text = json.dumps(event, ensure_ascii=False)
    if len(text.encode("utf-8")) <= limit:
        return text
    trimmed = dict(event)
    budget = limit // 4
    while budget >= 1024:
        for key in _BIG_FIELDS:
            value = trimmed.get(key)
            if value is None:
                continue
            s = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
            trimmed[key] = _truncate_bytes(s, budget)
        text = json.dumps(trimmed, ensure_ascii=False)
        if len(text.encode("utf-8")) <= limit:
            return text
        budget //= 2
    minimal = {k: v for k, v in trimmed.items() if k not in _BIG_FIELDS}
    minimal["truncated"] = True
    return json.dumps(minimal, ensure_ascii=False)


class SandboxHookExecutor:
    """HookRunner 的 command 执行器:事件走 env→stdin,命令在会话运行时里跑。

    ``cwd`` 可传 callable:同一轮 chat 里工作区可能被 cd/切项目改掉,构造时
    抓死初始目录会让后续 hook 一直在旧项目里查/改文件——执行时现取才是对的。
    """

    def __init__(self, runtime: CommandRunner, cwd, env: dict[str, str] | None = None) -> None:
        self._runtime = runtime
        self._cwd = cwd
        self._env = env or {}

    async def __call__(self, entry: HookEntry, event_json: str) -> tuple[int, str, str]:
        timeout = min(float(entry.timeout or 60), LIMITS.hook_timeout_max)
        if len(event_json.encode("utf-8")) > LIMITS.hook_payload_bytes:
            try:
                event_json = bounded_payload(json.loads(event_json))
            except ValueError:
                event_json = event_json[: LIMITS.hook_payload_bytes]
        command = f"printf '%s' \"$BLADE_HOOK_EVENT\" | /bin/sh -c {shlex.quote(entry.command)}"
        result = await self._runtime.run_command(
            command,
            cwd=self._cwd() if callable(self._cwd) else self._cwd,
            timeout=timeout,
            env={**self._env, "BLADE_HOOK_EVENT": event_json},
        )
        output = (result.output or "")[-LIMITS.hook_output_bytes :]
        return int(result.exit_code), output, output

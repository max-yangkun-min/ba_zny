"""Hook 资源:发现(纯函数)+ 沙盒执行器(设计 §3.5)。

- 发现:会话资源仓 ``hooks/<name>/hook.json``,坏条目跳过并 warning,永不整体丢配置;
  hook.json 的 ``hooks`` 段与 core.hooks 的 settings 格式相同,直接喂 HookRunner。
- 执行:一律在会话运行时(沙盒/daemon)里跑 ``/bin/sh -c``,事件 JSON 经环境变量
  ``BLADE_HOOK_EVENT`` 用 printf 送进 stdin;整包 ≤ 96 KB(超出从大字段截尾)。
  拿不到运行时 → 不执行任何 hook(整体禁用,不回退本地进程)。
- 每事件累计 300s 预算由 HookRunner 侧控制(见 core.hooks)。
"""

from __future__ import annotations

import json
import logging
import shlex
from pathlib import Path
from typing import Any

from blade_agent.core.hooks import HookEntry
from blade_agent.core.protocols.execution import CommandRunner

from .limits import LIMITS
from .store import ResourceStore

logger = logging.getLogger(__name__)

EVENTS = ("ChatStart", "SkillStart", "PreToolUse", "PostToolUse", "SkillEnd", "Stop")


def discover_hook_files(store: ResourceStore) -> list[Path]:
    """已安装 hook 资源的 hook.json 路径(只做存在性/可解析检查,规则解析交给 HookRunner)。"""
    out: list[Path] = []
    for item in store.list("hooks"):
        path = item.path / "hook.json"
        try:
            data = json.loads(path.read_text("utf-8"))
        except (OSError, ValueError) as exc:
            logger.warning("hook %s 的 hook.json 不可读,跳过: %s", item.name, exc)
            continue
        hooks = data.get("hooks") if isinstance(data, dict) else None
        if not isinstance(hooks, dict):
            logger.warning("hook %s 缺少 hooks 段,跳过", item.name)
            continue
        # 嵌套结构也是外部数据:任何一层形状不对(结构或叶子字段,如 {"hooks": 1}
        # 或 "type": [])都整包拒掉,不能留给 HookRunner 在每轮 chat 构造时抛异常
        # 把会话搞瘫。
        entries = 0
        malformed = False
        for rules in hooks.values():
            if not isinstance(rules, list):
                malformed = True
                break
            for g in rules:
                nested = g.get("hooks") if isinstance(g, dict) else None
                if not isinstance(nested, list) or not isinstance(g.get("matcher", ""), str):
                    malformed = True
                    break
                for e in nested:
                    if (
                        not isinstance(e, dict)
                        or not isinstance(e.get("type", "command"), str)
                        or not isinstance(e.get("command", ""), str)
                        or not isinstance(e.get("module", ""), str)
                        or not isinstance(e.get("timeout", 60), (int, float))
                        or isinstance(e.get("timeout", 60), bool)
                    ):
                        malformed = True
                        break
                if malformed:
                    break
                entries += len(nested)
            if malformed:
                break
        if malformed:
            logger.warning("hook %s 的 hooks 结构非法,跳过", item.name)
            continue
        if entries > LIMITS.hook_entries_per_package:
            logger.warning("hook %s 条目超过 %d,跳过", item.name, LIMITS.hook_entries_per_package)
            continue
        out.append(path)
    return out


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
    """HookRunner 的 command 执行器:事件走 env→stdin,命令在会话运行时里跑。"""

    def __init__(self, runtime: CommandRunner, cwd: str, env: dict[str, str] | None = None) -> None:
        self._runtime = runtime
        self._cwd = cwd
        self._env = env or {}

    async def __call__(self, entry: HookEntry, event_json: str) -> tuple[int, str, str]:
        timeout = min(float(entry.timeout or 60), LIMITS.hook_timeout_max)
        # env 值有进程/容器上限:超限先按大字段截尾,不然 hook 根本起不来
        if len(event_json.encode("utf-8")) > LIMITS.hook_payload_bytes:
            try:
                event_json = bounded_payload(json.loads(event_json))
            except ValueError:
                event_json = event_json[: LIMITS.hook_payload_bytes]
        # 事件 JSON 从 stdin 进;用户命令原样交给 sh -c
        command = f"printf '%s' \"$BLADE_HOOK_EVENT\" | /bin/sh -c {shlex.quote(entry.command)}"
        result = await self._runtime.run_command(
            command,
            cwd=self._cwd,
            timeout=timeout,
            env={**self._env, "BLADE_HOOK_EVENT": event_json},
        )
        output = (result.output or "")[-LIMITS.hook_output_bytes :]
        # 运行时只给一路合并输出:exit 2 时整段当 reason,否则整段当 stdout
        return int(result.exit_code), output, output

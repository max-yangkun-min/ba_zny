"""Hook 系统: 在 agent 关键生命周期节点拦截和修改行为。

支持两种 hook 类型:
  - "command": 运行 shell 命令 (stdin JSON, exit code + stdout/stderr)
  - "python":  导入 Python 模块并调用其 async handle() 函数

配置文件 (深度合并, 后者覆盖前者):
  ~/.agent/settings.json           # 用户级
  .agent/settings.json             # 项目级 (提交到 git)
  .agent/settings.local.json       # 项目本地 (gitignore)

各事件的 allow / deny 语义:

  | 事件         | allow                        | deny                                    |
  |-------------|------------------------------|-----------------------------------------|
  | PreToolUse  | 允许执行该工具                 | 拒绝执行，reason 作为错误返回给 agent      |
  | PostToolUse | 接受工具结果 (可通过           | 丢弃工具结果，reason 替代原结果作为错误     |
  |             | tool_result 字段替换)         |                                         |
  | Stop        | 允许 agent 停止               | 拒绝停止，reason 作为 user message       |
  |             |                              | 注入对话让 agent 继续工作                 |
  | ChatStart   | 允许处理该用户消息             | 拒绝处理，reason 直接返回给用户            |
  |             |                              | (不进入 agent loop)                      |
"""

from __future__ import annotations

import asyncio
import importlib.util
import json
import logging
import re
from copy import deepcopy
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Awaitable, Callable, Protocol

from .events import EventHandler, emit

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# 数据类
# ---------------------------------------------------------------------------


def copy_messages(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """深拷贝 LLM 消息，避免 hook 原地修改调用方的对话。"""
    return deepcopy(messages)


@dataclass
class HookEvent:
    """传递给 hook handler 的事件载荷。"""

    event_name: str  # "PreToolUse" | "PostToolUse" | "Stop" | "ChatStart"
    session_id: str = ""
    tool_name: str = ""
    tool_input: dict[str, Any] = field(default_factory=dict)
    tool_result: str = ""
    last_text: str = ""  # Stop 时 agent 的最后输出
    message: str = ""  # ChatStart 时用户消息


@dataclass
class HookResult:
    """Hook handler 的返回值。

    各字段在不同事件中的语义:

      | 字段        | PreToolUse      | PostToolUse       | Stop          | ChatStart        |
      |------------|-----------------|-------------------|---------------|------------------|
      | decision   | allow / deny    | allow / deny      | allow / deny  | allow / deny     |
      | reason     | 错误返回给 agent | 替代结果的错误信息  | user message  | 直接回复用户      |
      |            |                 |                   | (继续循环)     | (跳过 agent)     |
      | tool_input | 替换工具参数     | --                | --            | --               |
      | tool_result| --              | 替换工具返回值     | --            | --               |
    """

    decision: str = "allow"  # "allow" | "deny"
    reason: str = ""
    tool_input: dict[str, Any] | None = None  # 仅 PreToolUse
    tool_result: str | None = None  # 仅 PostToolUse


@dataclass
class HookContext:
    """提供给 Python hook handler 的上下文。"""

    history: list[dict[str, Any]]
    session_id: str
    cwd: str
    _event_handler: EventHandler | None = None
    _llm_caller: Callable[..., Any] | None = None

    async def call_llm(self, prompt: str) -> str:
        """调用 LLM，用于需要 AI 判断的 hook。"""
        if self._llm_caller is None:
            return "(call_llm not available)"
        return await self._llm_caller(prompt)

    async def exec(self, command: str, timeout: int = 30) -> str:
        """运行 shell 命令，返回 stdout。"""
        proc = await asyncio.create_subprocess_shell(
            command,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout, stderr = await asyncio.wait_for(proc.communicate(), timeout=timeout)
        except asyncio.TimeoutError:
            proc.kill()
            return f"(command timed out after {timeout}s)"
        return stdout.decode(errors="replace") + stderr.decode(errors="replace")

    def emit(self, event_type: str, **payload: Any) -> None:
        """发送自定义事件 (冒泡到 EventHandler)。建议使用 'hook:' 前缀。"""
        emit(self._event_handler, event_type, self.session_id, **payload)


@dataclass(frozen=True, slots=True)
class LlmRequestHookInput:
    """发送给 LLM 前传给 hook 的输入。"""

    messages: list[dict[str, Any]]
    turn_index: int
    context: HookContext


@dataclass(frozen=True, slots=True)
class LlmRequestHookOutput:
    """LlmRequest hook 的输出。"""

    messages: list[dict[str, Any]]
    changed: bool = True


class LlmRequestHook(Protocol):
    async def prepare_llm_request(self, request: LlmRequestHookInput) -> LlmRequestHookOutput | None:
        """在下一次 LLM 请求前返回新的对话。"""


# ---------------------------------------------------------------------------
# Hook 配置与加载
# ---------------------------------------------------------------------------


@dataclass
class HookEntry:
    """一个 hook 动作。"""

    type: str  # "command" | "python"
    command: str = ""  # type="command" 时的 shell 命令
    module: str = ""  # type="python" 时的 .py 文件路径
    timeout: int = 60


@dataclass
class HookRule:
    """一个 matcher + 一组 hook 动作，绑定到特定事件。"""

    matcher: str = ""  # 正则匹配 tool_name / skill_name 等
    hooks: list[HookEntry] = field(default_factory=list)

    def matches(self, target: str) -> bool:
        """检查此规则是否匹配目标字符串。"""
        if not self.matcher:
            return True  # 空 matcher 匹配所有
        try:
            return bool(re.search(self.matcher, target))
        except re.error:
            return self.matcher in target  # 正则语法错误时回退到子串匹配


def _load_settings(path: Path) -> dict[str, Any]:
    """加载单个 settings JSON 文件。"""
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return {}


def _parse_hooks_config(raw: dict[str, Any]) -> dict[str, list[HookRule]]:
    """将 settings 文件中的 'hooks' 段解析为类型化对象。"""
    hooks_raw = raw.get("hooks", {})
    result: dict[str, list[HookRule]] = {}

    for event_name, rules_list in hooks_raw.items():
        if not isinstance(rules_list, list):
            continue
        rules: list[HookRule] = []
        for rule_raw in rules_list:
            if not isinstance(rule_raw, dict):
                continue
            entries: list[HookEntry] = []
            for hook_raw in rule_raw.get("hooks", []):
                if not isinstance(hook_raw, dict):
                    continue
                entries.append(
                    HookEntry(
                        type=hook_raw.get("type", "command"),
                        command=hook_raw.get("command", ""),
                        module=hook_raw.get("module", ""),
                        timeout=hook_raw.get("timeout", 60),
                    )
                )
            if entries:
                rules.append(
                    HookRule(
                        matcher=rule_raw.get("matcher", ""),
                        hooks=entries,
                    )
                )
        if rules:
            result[event_name] = rules

    return result


def _merge_hook_configs(
    *configs: dict[str, list[HookRule]],
) -> dict[str, list[HookRule]]:
    """合并多层配置。同一事件的规则按层级拼接，不会覆盖。"""
    merged: dict[str, list[HookRule]] = {}
    for cfg in configs:
        for event_name, rules in cfg.items():
            merged.setdefault(event_name, []).extend(rules)
    return merged


# ---------------------------------------------------------------------------
# Hook 执行
# ---------------------------------------------------------------------------


# 外部执行器:(entry, stdin_json) -> (exit_code, stdout, stderr)。宿主注入后 command hook
# 不再在本进程起子进程,而是在会话运行时(沙盒/daemon)里跑。
CommandExecutor = Callable[[HookEntry, str], Awaitable[tuple[int, str, str]]]


async def _run_command_hook(
    entry: HookEntry,
    event: HookEvent,
    executor: CommandExecutor | None = None,
    *,
    timeout: float | None = None,
) -> HookResult:
    """通过子进程(或注入的执行器)执行 command hook。"""
    stdin_data = json.dumps(
        {
            "event_name": event.event_name,
            "session_id": event.session_id,
            "tool_name": event.tool_name,
            "tool_input": event.tool_input,
            "tool_result": event.tool_result,
            "last_text": event.last_text,
            "message": event.message,
        },
        ensure_ascii=False,
    )

    effective_timeout = entry.timeout if timeout is None else min(float(entry.timeout), timeout)
    try:
        if executor is not None:
            returncode, stdout_text, stderr_text = await asyncio.wait_for(
                executor(entry, stdin_data), timeout=effective_timeout
            )
            stdout_text, stderr_text = stdout_text.strip(), stderr_text.strip()
        else:
            proc = await asyncio.create_subprocess_shell(
                entry.command,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            stdout, stderr = await asyncio.wait_for(
                proc.communicate(stdin_data.encode()),
                timeout=effective_timeout,
            )
            returncode = proc.returncode
            stdout_text = stdout.decode(errors="replace").strip()
            stderr_text = stderr.decode(errors="replace").strip()
    except asyncio.TimeoutError:
        return HookResult(
            decision="allow", reason=f"Hook timed out after {effective_timeout:g}s"
        )
    except asyncio.CancelledError:
        raise
    except Exception as e:  # noqa: BLE001
        # 注入的执行器在会话运行时里跑,失败类型不止 OSError(daemon 断连、
        # 沙盒通信失败等)——hook 基础设施故障要 fail-open 成 allow,
        # 不能把整个 chat/工具调用一起打断;取消例外,照常向上传播。
        return HookResult(decision="allow", reason=f"Hook command failed: {e}")

    # exit 2 = deny, 其余 = allow
    if returncode == 2:
        return HookResult(decision="deny", reason=stderr_text or "Denied by hook")

    result = HookResult(decision="allow")
    # 尝试解析 stdout 中的结构化 JSON
    if stdout_text:
        try:
            parsed = json.loads(stdout_text)
            if isinstance(parsed, dict):
                if "tool_input" in parsed:
                    result.tool_input = parsed["tool_input"]
                if "tool_result" in parsed:
                    result.tool_result = parsed["tool_result"]
        except json.JSONDecodeError:
            pass  # 非 JSON stdout 对 command hook 忽略
    return result


async def _run_python_hook(
    entry: HookEntry,
    event: HookEvent,
    ctx: HookContext,
) -> HookResult:
    """导入 Python 模块并调用 handle() 执行 hook。"""
    module_path = Path(entry.module).resolve()
    if not module_path.exists():
        return HookResult(
            decision="allow", reason=f"Hook module not found: {entry.module}"
        )

    try:
        spec = importlib.util.spec_from_file_location("_hook_module", module_path)
        if spec is None or spec.loader is None:
            return HookResult(
                decision="allow", reason=f"Cannot load hook module: {entry.module}"
            )
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
    except Exception as e:
        return HookResult(decision="allow", reason=f"Hook module load error: {e}")

    handle_fn = getattr(mod, "handle", None)
    if handle_fn is None:
        return HookResult(
            decision="allow", reason=f"Hook module missing handle(): {entry.module}"
        )

    try:
        result = await asyncio.wait_for(handle_fn(event, ctx), timeout=entry.timeout)
    except asyncio.TimeoutError:
        return HookResult(
            decision="allow", reason=f"Python hook timed out after {entry.timeout}s"
        )
    except Exception as e:
        return HookResult(decision="allow", reason=f"Python hook error: {e}")

    if result is None:
        return HookResult(decision="allow")
    if isinstance(result, HookResult):
        return result
    return HookResult(decision="allow")


# ---------------------------------------------------------------------------
# HookRunner: 主入口
# ---------------------------------------------------------------------------


class HookRunner:
    """加载 hook 配置并将事件分发给匹配的 hook。

    用法:
        runner = HookRunner([
            Path.home() / ".agent" / "settings.json",
            Path(".agent/settings.json"),
            Path(".agent/settings.local.json"),
        ])
        result = await runner.run(event, ctx)
    """

    def __init__(
        self,
        settings_paths: list[Path],
        *,
        settings_payloads: list[dict[str, Any]] | None = None,
        llm_request_hooks: list[LlmRequestHook] | None = None,
        command_executor: CommandExecutor | None = None,
        event_budget_seconds: float | None = None,
        allowed_entry_types: frozenset[str] | None = None,
    ) -> None:
        # settings_payloads:调用方已读入并验证过的配置快照(外部安装包必须走
        # 这条——传路径会让本构造器二次读沙盒可写文件,产生 TOCTOU 窗口)
        configs = [_parse_hooks_config(_load_settings(p)) for p in settings_paths]
        configs += [_parse_hooks_config(d) for d in (settings_payloads or [])]
        self._rules = _merge_hook_configs(*configs)
        # 外部安装的 hook 包只允许 command 类型(经注入的执行器在会话运行时里跑);
        # python 类型是在本进程 import 执行的,决不能对外部内容开放——调用方按来源收紧。
        if allowed_entry_types is not None:
            for rules in self._rules.values():
                for rule in rules:
                    dropped = sorted({e.type for e in rule.hooks if e.type not in allowed_entry_types})
                    if dropped:
                        logger.warning("忽略不允许的 hook 类型条目: %s", dropped)
                        rule.hooks = [e for e in rule.hooks if e.type in allowed_entry_types]
        self._llm_request_hooks = list(llm_request_hooks or [])
        self._command_executor = command_executor
        # 每事件累计预算:多条串行 hook 合起来不能超过它(防一次工具调用等几小时)
        self._event_budget = event_budget_seconds

    @property
    def has_hooks(self) -> bool:
        return bool(self._rules or self._llm_request_hooks)

    def _find_matching(self, event_name: str, matcher_target: str) -> list[HookEntry]:
        """找到所有匹配事件和目标的 hook 条目。"""
        rules = self._rules.get(event_name, [])
        entries: list[HookEntry] = []
        for rule in rules:
            if rule.matches(matcher_target):
                entries.extend(rule.hooks)
        return entries

    async def run(self, event: HookEvent, ctx: HookContext) -> HookResult:
        """执行所有匹配的 hook，返回合并结果。

        任一 hook 返回 deny 则最终结果为 deny。
        tool_input / tool_result 以最后设置的为准。
        """
        # 根据事件类型确定 matcher 目标
        if event.event_name in ("PreToolUse", "PostToolUse"):
            target = event.tool_name
        elif event.event_name in ("SkillStart", "SkillEnd"):
            target = event.tool_name
        else:
            target = ""

        entries = self._find_matching(event.event_name, target)
        if not entries:
            return HookResult()

        # 串行执行所有匹配的 hook，后一个 hook 可以看到前一个 hook 的改动。
        merged = HookResult()
        deadline = (
            asyncio.get_running_loop().time() + self._event_budget
            if self._event_budget is not None
            else None
        )
        for entry in entries:
            result: HookResult | None = None
            remaining = None
            if deadline is not None:
                remaining = max(0.0, deadline - asyncio.get_running_loop().time())
                if remaining <= 0:
                    break
            if entry.type == "command":
                result = await _run_command_hook(
                    entry, event, self._command_executor, timeout=remaining
                )
            elif entry.type == "python":
                if remaining is not None:
                    try:
                        result = await asyncio.wait_for(
                            _run_python_hook(entry, event, ctx), timeout=remaining
                        )
                    except asyncio.TimeoutError:
                        result = HookResult(decision="allow", reason="Hook budget exceeded")
                else:
                    result = await _run_python_hook(entry, event, ctx)
            else:
                continue
            if result.decision == "deny":
                merged.decision = "deny"
                merged.reason = result.reason
            if result.tool_input is not None:
                merged.tool_input = result.tool_input
                event.tool_input = result.tool_input
            if result.tool_result is not None:
                merged.tool_result = result.tool_result
                event.tool_result = result.tool_result
        return merged

    async def run_llm_request_hooks(
        self,
        request: LlmRequestHookInput,
    ) -> LlmRequestHookOutput:
        """串行执行 LlmRequest hooks。"""
        messages = copy_messages(request.messages)
        changed = False
        for hook in self._llm_request_hooks:
            step_input = LlmRequestHookInput(
                messages=copy_messages(messages),
                turn_index=request.turn_index,
                context=request.context,
            )
            step_output = await hook.prepare_llm_request(step_input)
            if step_output is None or not step_output.changed:
                continue
            messages = copy_messages(step_output.messages)
            changed = True

        return LlmRequestHookOutput(messages=messages, changed=changed)

    # ------------------------------------------------------------------
    # 高层便捷方法 (供 agent_loop / engine 调用，保持调用点简洁)
    # ------------------------------------------------------------------

    async def check_pre_tool_use(
        self,
        ctx: HookContext,
        tool_name: str,
        tool_input: dict[str, Any],
    ) -> HookResult:
        """执行 PreToolUse hooks。调用方检查 .decision 和 .tool_input。"""
        event = HookEvent(
            event_name="PreToolUse",
            session_id=ctx.session_id,
            tool_name=tool_name,
            tool_input=tool_input,
        )
        return await self.run(event, ctx)

    async def check_post_tool_use(
        self,
        ctx: HookContext,
        tool_name: str,
        tool_input: dict[str, Any],
        tool_result: str,
    ) -> HookResult:
        """执行 PostToolUse hooks。调用方检查 .decision 和 .tool_result。"""
        event = HookEvent(
            event_name="PostToolUse",
            session_id=ctx.session_id,
            tool_name=tool_name,
            tool_input=tool_input,
            tool_result=tool_result,
        )
        return await self.run(event, ctx)

    async def check_stop(
        self,
        ctx: HookContext,
        last_text: str,
    ) -> HookResult:
        """执行 Stop hooks。调用方检查 .decision 和 .reason。"""
        event = HookEvent(
            event_name="Stop",
            session_id=ctx.session_id,
            last_text=last_text,
        )
        return await self.run(event, ctx)

    async def check_skill_start(
        self,
        ctx: HookContext,
        skill_name: str,
        tool_input: dict[str, Any],
    ) -> HookResult:
        """执行 SkillStart hooks(matcher 匹配技能名)。deny 可阻止技能执行。"""
        event = HookEvent(
            event_name="SkillStart",
            session_id=ctx.session_id,
            tool_name=skill_name,
            tool_input=tool_input,
        )
        return await self.run(event, ctx)

    async def check_skill_end(
        self,
        ctx: HookContext,
        skill_name: str,
        tool_input: dict[str, Any],
        tool_result: str,
    ) -> HookResult:
        """执行 SkillEnd hooks。调用方可用 .tool_result 改写技能输出。"""
        event = HookEvent(
            event_name="SkillEnd",
            session_id=ctx.session_id,
            tool_name=skill_name,
            tool_input=tool_input,
            tool_result=tool_result,
        )
        return await self.run(event, ctx)

    async def check_chat_start(
        self,
        ctx: HookContext,
        message: str,
    ) -> HookResult:
        """执行 ChatStart hooks。调用方检查 .decision 和 .reason。"""
        event = HookEvent(
            event_name="ChatStart",
            session_id=ctx.session_id,
            message=message,
        )
        return await self.run(event, ctx)

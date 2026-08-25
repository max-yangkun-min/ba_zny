"""Hook 资源:发现(纯函数)+ 沙盒执行器(设计 §3.5)。

- 发现:会话资源仓 ``hooks/<name>/hook.json``,坏条目跳过并 warning,永不整体丢配置;
  hook.json 的 ``hooks`` 段与 core.hooks 的 settings 格式相同,直接喂 HookRunner。
- 执行:一律在会话运行时(沙盒/daemon)里跑 ``/bin/sh -c``,事件 JSON 经环境变量
  ``BLADE_HOOK_EVENT`` 用 printf 送进 stdin;整包 ≤ 96 KB(超出从大字段截尾)。
  拿不到运行时 → 不执行任何 hook(整体禁用,不回退本地进程)。
- 每事件累计 300s 预算由 HookRunner 侧控制(见 core.hooks)。
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import shlex
from typing import Any

from blade_agent.core.hooks import HookEntry
from blade_agent.core.protocols.execution import CommandRunner

from .limits import LIMITS
from .fetch import read_manifest_bytes
from .store import ResourceStore

logger = logging.getLogger(__name__)

EVENTS = ("ChatStart", "SkillStart", "PreToolUse", "PostToolUse", "SkillEnd", "Stop")

# 外部 matcher 只放行保守子集:字面量字符 + | 选择 + * 通配 + 锚点。
# 没有分组/花括号/反斜杠/加号问号,构不成嵌套量词,回溯必然线性。
_SAFE_MATCHER_RE = re.compile(r"^[A-Za-z0-9_.:\-|*^$ ]*$")


def _compilable(pattern: str) -> bool:
    try:
        re.compile(pattern)
        return True
    except re.error:
        return False


def discover_hook_files(store: ResourceStore) -> list[dict[str, Any]]:
    """已安装 hook 资源的**已解析快照**(尺寸/嵌套/matcher/叶子字段全部在此验过)。

    必须返回解析结果而不是路径:hook.json 在沙盒可写树里,返回路径让 HookRunner
    二次读文件,沙盒代码可以在两次读之间把内容换成巨型/深嵌套文档或灾难 matcher
    (TOCTOU)。快照一次读定,后续构造只消费内存里这份已验证数据。"""
    out: list[dict[str, Any]] = []
    for item in store.list("hooks"):
        path = item.path / "hook.json"
        try:
            # 沙盒可写树上的读取一律走 no-follow 有界读:普通 stat+read 会被
            # "换成 /dev/zero 软链"骗过(stat 报小、读无 EOF),在事件循环上读爆内存
            raw = read_manifest_bytes(path, LIMITS.hook_manifest_bytes)
            if raw is None:
                logger.warning("hook %s 的 hook.json 缺失/超限/非普通文件,跳过", item.name)
                continue
            # 包内容挂载在沙盒可写树:host 账本记录的内容哈希必须对得上——
            # 沙盒代码改写 hook.json 坐等 digest 命中的话,这里隔离并清账本,
            # 让下轮对账重装干净副本,被篡改的配置一次也不会执行
            expected = str(store.meta("hooks", item.name).get("sha256") or "")
            if expected and hashlib.sha256(raw).hexdigest() != expected:
                logger.warning("hook %s 的 hook.json 与安装记录不符(疑似被篡改),隔离并待重装", item.name)
                store.quarantine("hooks", item.name)
                continue
            data = json.loads(raw.decode("utf-8"))
        except (OSError, ValueError, RecursionError) as exc:
            # RecursionError:字节数达标但嵌套极深的合法 JSON 也能打穿解析器,
            # 一样按坏包跳过,不能让每轮 chat 的构造跟着炸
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
                matcher = g.get("matcher", "") if isinstance(g, dict) else None
                # matcher 会被 HookRunner 直接喂给 re.search 在事件循环上执行:外部包
                # 只放行"字面量/竖线选择/星号"级别的保守子集,禁掉分组/量词嵌套,
                # 否则 ^(a+)+$ 这类灾难性回溯能把所有用户的 chat 一起卡死。
                if (
                    not isinstance(nested, list)
                    or not isinstance(matcher, str)
                    or not _SAFE_MATCHER_RE.fullmatch(matcher)
                    # 多个通配段仍可组合爆炸(`.*.*.*…Z` 对短目标也是 O(n^k)):
                    # 目标是工具/技能名,两个 `*` 足够表达 `*foo*`,再多整包拒收
                    or matcher.count("*") > 2
                    or not _compilable(matcher)
                ):
                    malformed = True
                    break
                for e in nested:
                    timeout = e.get("timeout", 60) if isinstance(e, dict) else None
                    if (
                        not isinstance(e, dict)
                        or not isinstance(e.get("type", "command"), str)
                        or not isinstance(e.get("command", ""), str)
                        or not isinstance(e.get("module", ""), str)
                        or not isinstance(timeout, (int, float))
                        or isinstance(timeout, bool)
                        # timeout ≤ 0 会让 wait_for 在命令执行前就超时,守卫 hook
                        # 拿默认 allow —— 等于一个"合法 JSON"就能静默解除 deny 规则
                        or not timeout > 0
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
        out.append(data)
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
            cwd=self._cwd() if callable(self._cwd) else self._cwd,
            timeout=timeout,
            env={**self._env, "BLADE_HOOK_EVENT": event_json},
        )
        output = (result.output or "")[-LIMITS.hook_output_bytes :]
        # 运行时只给一路合并输出:exit 2 时整段当 reason,否则整段当 stdout
        return int(result.exit_code), output, output

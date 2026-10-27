"""skill 目录里 ``flows/<name>.yaml`` 的读取、校验与命令展开(展开结果交给 Go runner 执行)。

一个 skill 可以带固定流程:``flows/main.yaml`` 是技能主体,其余是正文按名字调用的内部
流程。节点词表沿用 DSL v1(agent / command / parallel / choice / end),``{{id}}`` 引用
前序步骤或输入;command 里的引用经环境变量传值(shell 层关闭注入面)。

这里是运行时唯一的校验点:文件来自沙盒可写树,发布侧(bh)拦过一遍不能当作已信任。
校验失败抛 ``FlowError``(中文原因,直接回给模型/用户),没有降级路径。
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path

import yaml

from .fetch import read_manifest_nofollow
from .limits import LIMITS

FLOW_VERSION = 1
FLOW_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
STEP_ID_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
REF_RE = re.compile(r"\{\{([a-z][a-z0-9_]{0,31})\}\}")
MAX_DESC = 4096


class FlowError(ValueError):
    """流程文件不合法:消息就是给人看的原因。"""


@dataclass(frozen=True, slots=True)
class FlowStep:
    id: str
    type: str
    description: str
    prompt: str = ""
    skill: str = ""
    command: str = ""
    branches: tuple[tuple["FlowStep", ...], ...] = ()  # parallel
    then: tuple["FlowStep", ...] = ()  # choice
    else_: tuple["FlowStep", ...] = ()  # choice
    else_stop: bool = False  # choice:条件不成立就结束整条流程
    else_output: str = ""  # choice + else_stop:结束时的输出模板
    output: str = ""  # end:输出模板


@dataclass(frozen=True, slots=True)
class Flow:
    name: str
    inputs: list[dict] = field(default_factory=list)
    steps: tuple[FlowStep, ...] = ()
    result: str = ""


def _snippet(text: str, limit: int = 24) -> str:
    flat = " ".join(str(text or "").split())
    if len(flat) <= limit:
        return flat
    cut = limit - 1
    # 不切断 {{ref}}:前端把它渲染成引用胶囊,切一半就露出 "{{langu…"
    for match in _ANY_REF_RE.finditer(flat):
        if match.start() < cut < match.end():
            cut = match.end()
            break
    return flat if cut >= len(flat) else flat[:cut] + "…"


def _step_desc(step: dict, sid: str) -> str:
    """没写 description 就取提示词/命令摘要,不给前端裸 id。"""
    desc = str(step.get("description") or "").strip()
    if desc:
        return desc[:MAX_DESC]
    stype = step.get("type")
    if stype == "agent":
        return _snippet(step.get("prompt") or "") or sid
    if stype in ("command", "choice"):
        command = str(step.get("command") or "")
        return _snippet(command if command.strip() else step.get("prompt") or "") or sid
    return sid


_ANY_REF_RE = re.compile(r"\{\{([^{}]*)\}\}")
_STEP_LISTS = ("then", "else")
MAX_INPUTS = 16


def _text(step: dict, key: str, sid: str, *, required: bool) -> str | None:
    value = step.get(key)
    if value is None:
        if required:
            raise FlowError(f"步骤 {sid} 缺少 {key}")
        return None
    if not isinstance(value, str):
        raise FlowError(f"步骤 {sid} 的 {key} 必须是字符串(YAML 里 true/false/数字要加引号)")
    if required and not value.strip():
        raise FlowError(f"步骤 {sid} 的 {key} 不能为空")
    if len(value) > LIMITS.flow_text_chars:
        raise FlowError(f"步骤 {sid} 的 {key} 过长")
    return value


def _walk(steps: list, depth: int = 0):
    """顶层 + 一层分支(parallel 的 branches、choice 的 then/else);规则不允许更深的嵌套。"""
    for step in steps:
        if not isinstance(step, dict):
            continue
        yield step
        if depth >= 1:
            continue
        branches = step.get("branches")
        if isinstance(branches, list):
            for branch in branches:
                if isinstance(branch, list):
                    yield from _walk(branch, depth + 1)
        for key in _STEP_LISTS:
            sub = step.get(key)
            if isinstance(sub, list):
                yield from _walk(sub, depth + 1)


def _fill_step_ids(steps: object, reserved: set[str]) -> None:
    """省略 ``id`` 的步骤按出现顺序补 ``s1, s2…``,跳过显式占用的 id 与输入名(同一命名空间)。"""
    if not isinstance(steps, list):
        return
    taken = set(reserved) | {s.get("id") for s in _walk(steps) if isinstance(s.get("id"), str)}
    counter = 0
    for step in _walk(steps):
        if step.get("id") is not None:
            continue
        while True:
            counter += 1
            candidate = f"s{counter}"
            if candidate not in taken:
                break
        taken.add(candidate)
        step["id"] = candidate


_TOP_KEYS = {"version", "inputs", "steps", "result"}
_COMMON_KEYS = {"id", "type", "description"}
_STEP_KEYS = {
    "agent": _COMMON_KEYS | {"prompt", "skill"},
    "command": _COMMON_KEYS | {"command"},
    "parallel": _COMMON_KEYS | {"branches"},
    "choice": _COMMON_KEYS | {"prompt", "command", "then", "else", "else_stop", "else_output"},
    "end": _COMMON_KEYS | {"output"},
}


def _validate_steps(steps: list, seen: set[str], *, nested: bool, in_parallel: bool = False) -> int:
    total = 0
    for step in steps:
        if not isinstance(step, dict):
            raise FlowError("step 必须是对象")
        sid = step.get("id")
        if not (isinstance(sid, str) and STEP_ID_RE.fullmatch(sid)):
            raise FlowError(f"step id 非法: {sid!r}(小写字母开头,字母/数字/下划线,≤32)")
        if sid in seen:
            raise FlowError(f"step id 重复: {sid}")
        seen.add(sid)
        _text(step, "description", sid, required=False)
        stype = step.get("type")
        extra = sorted(map(str, set(step) - _STEP_KEYS.get(stype if isinstance(stype, str) else "", set(step))))
        if extra:
            raise FlowError(f"步骤 {sid} 有不认识的字段: {'、'.join(map(str, extra))}")
        total += 1
        if stype == "agent":
            _text(step, "prompt", sid, required=True)
            _text(step, "skill", sid, required=False)
        elif stype == "command":
            _text(step, "command", sid, required=True)
        elif stype in ("parallel", "choice"):
            if nested:
                raise FlowError(f"步骤 {sid}: 分支内不可再嵌套 {stype}")
            if stype == "parallel":
                branches = step.get("branches")
                lo, hi = 2, LIMITS.flow_parallel_branches
                if not (isinstance(branches, list) and lo <= len(branches) <= hi):
                    raise FlowError(f"parallel 步骤 {sid} 需要 {lo}~{hi} 个分支")
                for branch in branches:
                    if not (isinstance(branch, list) and branch):
                        raise FlowError(f"parallel 步骤 {sid} 的分支必须是非空步骤数组")
                    total += _validate_steps(branch, seen, nested=True, in_parallel=True)
            else:
                total += _validate_choice(step, sid, seen)
        elif stype == "end":
            _text(step, "output", sid, required=False)
            if in_parallel:
                raise FlowError(f"步骤 {sid}: 结束节点不能放在并行分支里")
            if step is not steps[-1]:
                raise FlowError(f"步骤 {sid}: 结束节点后面不能再有步骤")
        else:
            raise FlowError(f"步骤 {sid} 的 type 未知: {stype!r}")
    return total


def _validate_choice(step: dict, sid: str, seen: set[str]) -> int:
    has_prompt = bool((_text(step, "prompt", sid, required=False) or "").strip())
    has_command = bool((_text(step, "command", sid, required=False) or "").strip())
    if has_prompt == has_command:
        raise FlowError(f"choice 步骤 {sid} 的条件必须二选一:prompt 或 command")
    then_steps = step.get("then")
    if not (isinstance(then_steps, list) and then_steps):
        raise FlowError(f"choice 步骤 {sid} 的 then 必须是非空步骤数组")
    total = _validate_steps(then_steps, seen, nested=True)
    else_steps = step.get("else")
    if else_steps is not None:
        if not isinstance(else_steps, list):
            raise FlowError(f"choice 步骤 {sid} 的 else 必须是步骤数组")
        total += _validate_steps(else_steps, seen, nested=True)
    else_stop = step.get("else_stop")
    if else_stop is not None and not isinstance(else_stop, bool):
        raise FlowError(f"choice 步骤 {sid} 的 else_stop 必须是布尔")
    if else_stop:
        if else_steps:
            raise FlowError(f"choice 步骤 {sid}: else_stop 与 else 分支不能同时给")
        _text(step, "else_output", sid, required=False)
    return total


def _validate_inputs(inputs: object, step_ids: set[str]) -> list[str]:
    """顶层 inputs 声明:与步骤 id 同命名空间,同规则同上限。"""
    if inputs is None:
        return []
    if not isinstance(inputs, list) or len(inputs) > MAX_INPUTS:
        raise FlowError(f"inputs 必须是数组(最多 {MAX_INPUTS} 个参数)")
    names: list[str] = []
    for item in inputs:
        if not isinstance(item, dict):
            raise FlowError("inputs 每项必须是对象")
        name = item.get("name")
        if not (isinstance(name, str) and STEP_ID_RE.fullmatch(name)):
            raise FlowError(f"输入参数名非法: {name!r}(小写字母开头,字母/数字/下划线,≤32)")
        if name in names:
            raise FlowError(f"输入参数名重复: {name}")
        if name in step_ids:
            raise FlowError(f"输入参数 {name} 与步骤 id 重名")
        unknown = sorted(map(str, set(item) - {"name", "description", "default", "required"}))
        if unknown:
            raise FlowError(f"输入参数 {name} 有不认识的字段: {'、'.join(map(str, unknown))}(只能用 name / description / default / required)")
        for key in ("description", "default"):
            value = item.get(key)
            if value is None:
                continue
            if not isinstance(value, str):
                raise FlowError(f"输入参数 {name} 的 {key} 必须是字符串")
            if len(value) > LIMITS.flow_text_chars:
                raise FlowError(f"输入参数 {name} 的 {key} 过长")
        if item.get("required") is not None and not isinstance(item["required"], bool):
            raise FlowError(f"输入参数 {name} 的 required 必须是布尔")
        names.append(name)
    return names


def _check_template(template: str, available: set[str], where: str) -> None:
    for ref in _ANY_REF_RE.findall(template):
        if not STEP_ID_RE.fullmatch(ref):
            raise FlowError(f"{where} 的引用 {{{{{ref}}}}} 不是合法 step id")
        if ref not in available:
            raise FlowError(f"{where} 引用了尚不可用的步骤: {ref!r}")


def _check_shell(command: str, where: str) -> None:
    try:
        shell_command(command)
    except ValueError as exc:
        raise FlowError(f"{where}不合法: {exc}") from None


_SHELL_VAR = re.compile(r"\$\{?([A-Za-z_][A-Za-z0-9_]*)")
# 沙盒里本来就有的环境变量,撞了步骤 id 也是真想用它,不拦
_REAL_ENV = frozenset({
    "PATH", "HOME", "USER", "PWD", "OLDPWD", "SHELL", "LANG", "LC_ALL", "TERM", "TMPDIR", "HOSTNAME", "IFS", "RANDOM",
})


def _check_env_guess(command: str, known: set[str], label: str) -> None:
    """``$QUOTE`` 这类自己猜的变量名拿不到前序结果(只有 ``{{id}}`` 会注入);命令里自己赋过值的变量不算。
    ponytail: 按名字撞 id 判断,常见环境变量放行(_REAL_ENV);别的真环境变量撞名再补进去。"""
    # 单引号里和 \$ 转义的 $ 不展开，先去掉再扫
    for m in _SHELL_VAR.finditer(re.sub(r"'[^']*'|\\\$", "", command)):
        name = m.group(1)
        if name in _REAL_ENV or name.startswith("BLADE_"):
            continue
        hit = next((k for k in (name, name.lower()) if k in known), None)
        n = re.escape(name)
        # 命令里自己绑定的变量：赋值、for 循环变量、read 读入
        bound = rf"(?<![\w$]){n}=|\bfor\s+{n}\b|\bread\b[^;|&\n]*(?<![\w$-]){n}\b"
        if hit and not re.search(bound, command):
            raise FlowError(f"{label} 里的 ${name} 拿不到前序结果:引用步骤 {hit} 的值请直接写 {{{{{hit}}}}}")


def _check_references(steps: list, available: set[str]) -> set[str]:
    """按执行顺序校验引用,返回执行完后保证存在的 id 集合。"""
    current = set(available)
    for step in steps:
        sid = step["id"]
        stype = step["type"]
        if stype == "agent":
            _check_template(step["prompt"], current, f"步骤 {sid} 的 prompt")
        elif stype == "command":
            _check_template(step["command"], current, f"步骤 {sid} 的 command")
            _check_shell(step["command"], f"步骤 {sid} 的 command ")
            _check_env_guess(step["command"], current, f"步骤 {sid} 的 command")
        elif stype == "end":
            if (step.get("output") or "").strip():
                _check_template(step["output"], current, f"步骤 {sid} 的 output")
            continue
        elif stype == "parallel":
            produced: set[str] = set()
            for branch in step["branches"]:
                produced |= _check_references(branch, current) - current
            current |= produced
        elif stype == "choice":
            has_command = bool((step.get("command") or "").strip())
            cond = step["command"] if has_command else step["prompt"]
            _check_template(cond, current, f"步骤 {sid} 的条件")
            if has_command:
                _check_shell(cond, f"步骤 {sid} 的条件")
                _check_env_guess(cond, current, f"步骤 {sid} 的条件")
            _check_references(step["then"], current)
            if step.get("else"):
                _check_references(step["else"], current)
            if step.get("else_stop") and isinstance(step.get("else_output"), str):
                _check_template(step["else_output"], current, f"步骤 {sid} 的 else_output")
        current.add(sid)
    return current


def validate_flow_dict(data: object) -> dict:
    """已反序列化的流程 → 校验过的 dict(原地补齐省略的 step id);非法抛 FlowError。"""
    if not isinstance(data, dict):
        raise FlowError("流程顶层必须是对象")
    unknown = sorted(map(str, set(data) - _TOP_KEYS))
    if unknown:
        raise FlowError(f"流程顶层有不认识的字段: {'、'.join(map(str, unknown))}(只能用 version / inputs / steps / result)")
    data.setdefault("version", FLOW_VERSION)
    if type(data.get("version")) is not int or data["version"] != FLOW_VERSION:
        raise FlowError(f"流程的 version 必须是 {FLOW_VERSION}")
    inputs = data.get("inputs")
    reserved = (
        {i["name"] for i in inputs if isinstance(i, dict) and isinstance(i.get("name"), str)}
        if isinstance(inputs, list) else set()
    )
    _fill_step_ids(data.get("steps"), reserved)
    steps = data.get("steps")
    if not isinstance(steps, list) or not steps:
        raise FlowError("流程必须包含非空 steps 数组")
    seen: set[str] = set()
    total = _validate_steps(steps, seen, nested=False)
    if total > LIMITS.flow_steps:
        raise FlowError(f"步骤总数超过上限 {LIMITS.flow_steps}")
    input_names = _validate_inputs(inputs, seen)
    result = data.get("result")
    if result is not None and not isinstance(result, str):
        raise FlowError("result 必须是字符串")
    available = _check_references(steps, set(input_names))
    if isinstance(result, str):
        _check_template(result, available, "result")
    return data


def _build(step: dict) -> FlowStep:
    sid, stype = step["id"], step["type"]
    desc = _step_desc(step, sid)
    if stype == "agent":
        return FlowStep(id=sid, type="agent", description=desc, prompt=step["prompt"], skill=(step.get("skill") or "").strip())
    if stype == "command":
        return FlowStep(id=sid, type="command", description=desc, command=step["command"])
    if stype == "end":
        return FlowStep(id=sid, type="end", description=desc, output=step.get("output") or "")
    if stype == "parallel":
        return FlowStep(
            id=sid, type="parallel", description=desc,
            branches=tuple(tuple(_build(s) for s in branch) for branch in step["branches"]),
        )
    return FlowStep(
        id=sid, type="choice", description=desc,
        prompt=step.get("prompt") or "", command=step.get("command") or "",
        then=tuple(_build(s) for s in step["then"]),
        else_=tuple(_build(s) for s in step.get("else") or ()),
        else_stop=bool(step.get("else_stop")),
        else_output=step.get("else_output") or "",
    )


def parse_flow(data: object, *, name: str) -> Flow:
    """已加载的 YAML/JSON 对象 → Flow;不合法抛 FlowError。"""
    data = validate_flow_dict(data)
    inputs: list[dict] = []
    for item in data.get("inputs") or []:
        entry = {"name": item["name"], "description": item.get("description") or "", "required": bool(item.get("required"))}
        if item.get("default") is not None:
            entry["default"] = item["default"]
        inputs.append(entry)
    return Flow(
        name=name,
        inputs=inputs,
        steps=tuple(_build(s) for s in data["steps"]),
        result=data.get("result") or "",
    )


def load_flow(path: Path) -> Flow | None:
    """读 skill 目录里的一个流程文件(path 须是规范路径,途经的链接一律拒)。
    None = 文件不存在;不合法抛 FlowError。"""
    name = path.stem
    if path.suffix != ".yaml" or not FLOW_NAME_RE.match(name):
        raise FlowError(f"流程文件名不合法: {path.name}(应为 flows/<小写名>.yaml)")
    try:
        raw = read_manifest_nofollow(path, LIMITS.flow_file_bytes)
    except OSError as exc:
        raise FlowError(f"读取 {path.name} 失败: {exc}") from exc
    if raw is None:
        if path.is_symlink() or path.exists():
            raise FlowError(
                f"{path.name} 不是普通文件、路径里有链接或超过 {LIMITS.flow_file_bytes // 1024} KiB"
            )
        return None
    try:
        data = yaml.safe_load(raw.decode("utf-8"))
    except (yaml.YAMLError, UnicodeDecodeError, RecursionError) as exc:
        raise FlowError(f"{path.name} 不是合法的 YAML: {str(exc).splitlines()[0]}") from exc
    return parse_flow(data, name=name)


# 结束标记:'WORD' / "WORD" / \\WORD / WORD,取 bash 去引号后的字面量;
# 不加引号的必须字母/下划线开头,否则 (( 1 << 2 )) 的移位会被认成 heredoc
_HEREDOC_RE = re.compile(r"""<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_][A-Za-z0-9_.-]*))""")


def shell_command(command: str) -> tuple[str, list[str]]:
    """``{{id}}`` → ``${BLADE_STEP_id}`` 变量展开;返回 (命令文本, 引用 id 列表)。

    按引号上下文选替换形式,保证任何位置都是合法 shell 且值不被二次解析:
    注入面在 shell 层关闭——值走 env,不进文本。
    """
    out: list[str] = []
    stack: list[str | None] = [None]
    kinds: list[str] = [""]
    depth: list[int] = [0]
    ids: list[str] = []
    ticks = 0

    def _push(text: str) -> None:
        nonlocal ticks
        out.append(text)
        ticks += text.count("`")

    heredocs: list[tuple[str, bool]] = []
    i, n = 0, len(command)
    while i < n:
        ch = command[i]
        quote = stack[-1]
        if ch == "\n" and quote is None and heredocs:
            _push(ch)
            i += 1
            for delimiter, strip_tabs in heredocs:
                while i < n:
                    end = command.find("\n", i)
                    line = command[i:] if end == -1 else command[i:end]
                    i = n if end == -1 else end + 1
                    _push(line + ("" if end == -1 else "\n"))
                    if (line.lstrip("\t") if strip_tabs else line) == delimiter:
                        break
                    if REF_RE.search(line):
                        raise ValueError(
                            f"heredoc 正文里不能直接引用 {{{{id}}}}(值会带上引号或不展开);改用 printf '%s' {{{{id}}}} 写文件: {command!r}"
                        )
            heredocs = []
            continue
        if quote is None and command.startswith("<<", i) and not command.startswith("<<<", i):
            m = _HEREDOC_RE.match(command, i)
            if m:
                heredocs.append((m.group(2) or m.group(3) or m.group(4), m.group(1) == "-"))
                _push(m.group(0))
                i = m.end()
                continue
        if quote != "'" and command.startswith("$((", i):
            parens, j = 0, i + 3
            while j < n:
                if command[j] == "(":
                    parens += 1
                elif command[j] == ")":
                    if parens:
                        parens -= 1
                    elif command.startswith("))", j):
                        break
                j += 1
            else:
                raise ValueError(f"命令的 $(( 未闭合: {command!r}")
            if REF_RE.search(command, i, j):
                raise ValueError(f"算术展开 $(( )) 里不能引用 {{{{id}}}};先赋给变量再算: {command!r}")
            _push(command[i : j + 2])
            i = j + 2
            continue
        if quote != "'" and ch == "\\" and i + 1 < n:
            _push(command[i : i + 2])
            i += 2
            continue
        if quote != "'" and command.startswith("$(", i):
            stack.append(None)
            kinds.append("$(")
            depth.append(0)
            _push("$(")
            i += 2
            continue
        if quote != "'" and ch == "`":
            if len(stack) > 1 and stack[-1] is None and kinds[-1] == "`" and ticks % 2 == 1:
                stack.pop()
                kinds.pop()
                depth.pop()
            else:
                stack.append(None)
                kinds.append("`")
                depth.append(0)
            _push(ch)
            i += 1
            continue
        if quote is None and ch == "(" and len(stack) > 1:
            depth[-1] += 1
            _push(ch)
            i += 1
            continue
        if quote is None and ch == ")" and len(stack) > 1:
            if depth[-1]:
                depth[-1] -= 1
            elif kinds[-1] == "$(":
                stack.pop()
                kinds.pop()
                depth.pop()
            _push(ch)
            i += 1
            continue
        if ch in ("'", '"') and (quote is None or quote == ch):
            stack[-1] = None if quote == ch else ch
            _push(ch)
            i += 1
            continue
        m = REF_RE.match(command, i)
        if m:
            var = f"${{BLADE_STEP_{m.group(1)}}}"
            _push(var if quote == '"' else f'"{var}"' if quote is None else f"'\"{var}\"'")
            if m.group(1) not in ids:
                ids.append(m.group(1))
            i = m.end()
            continue
        _push(ch)
        i += 1
    if stack[-1] is not None or len(stack) > 1:
        raise ValueError(f"命令的引号或 $( 未闭合: {command!r}")
    return "".join(out), ids

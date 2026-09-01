"""Prepare a read-only operations-analysis workspace.

This module deliberately reports observations only.  It does not classify a
failure, infer what a command means, or decide whether a signal is actionable.
"""

from __future__ import annotations

import csv
import json
import re
import shlex
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from statistics import median
from typing import Any, Iterable, Mapping

import yaml

from ..sessions.history import FILE_REF_PREFIX, JsonlHistoryStore

FILTER_SECONDS = 5 * 60

# This is intentionally a broad, boring shell-tool list.  It is a heuristic,
# not a platform CLI registry; missing a common tool merely creates a signal.
COMMON_COMMANDS = frozenset(
    """[ awk basename bc break bzip2 cat cd chgrp chmod chown cmp comm command cp
    date dd df diff dirname du echo eval exec exit export false fg find fold
    git grep gunzip head history ifconfig kill less ln ls make mkdir mktemp more mv
    nohup printf pwd read realpath rm rmdir sed seq sh shift sleep sort source split
    ssh stat strings su tail tar tee test time timeout tr true type ulimit umask
    unalias uniq unset wc which xargs zip curl wget python python3 python2 pip pip3
    node npm pnpm yarn uv go java ruby perl cargo rustc gcc g++ clang bash zsh fish
    env openssl sqlite3 psql mysql docker kubectl jq yq rsync ffmpeg pgrep pkill
    """.split()
)


@dataclass(frozen=True, slots=True)
class FailureEvent:
    session_id: str
    timestamp: str
    command: str
    command_names: tuple[str, ...]
    exit_code: int | None
    timed_out: bool
    error_marked: bool
    output_summary: str


@dataclass(frozen=True, slots=True)
class CommandStat:
    command: str
    calls: int
    failures: int
    sessions: int
    common_command: bool


@dataclass(frozen=True, slots=True)
class SessionScan:
    session_id: str
    timestamps: tuple[str, ...]
    record_count: int
    command_stats: tuple[CommandStat, ...]
    failures: tuple[FailureEvent, ...]
    non_common_commands: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class PreparationResult:
    source_workspace: Path
    output_workspace: Path
    total_sessions: int
    selected_sessions: int
    skipped_legacy_sessions: tuple[str, ...]
    skipped_missing_history: tuple[str, ...]
    skipped_parse_errors: tuple[str, ...]
    total_records: int
    selected_records: int
    scans: tuple[SessionScan, ...]


def _parse_timestamp(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _timestamp_text(value: Any) -> str:
    return value if isinstance(value, str) else ""


def _content_text(value: Any) -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "".join(
            str(part.get("text", ""))
            for part in value
            if isinstance(part, dict) and part.get("type") == "text"
        )
    return str(value) if value is not None else ""


def _json_object(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return value
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
        except (TypeError, ValueError):
            return {}
        return parsed if isinstance(parsed, dict) else {}
    return {}


def _mapping(value: Any) -> Mapping[str, Any]:
    return value if isinstance(value, Mapping) else {}


def _command_from_call(call: Mapping[str, Any]) -> str | None:
    function = call.get("function")
    payload = function if isinstance(function, Mapping) else call
    if str(payload.get("name", "")) not in {"Bash", "bash"}:
        return None
    arguments = _json_object(payload.get("arguments", call.get("arguments")))
    command = arguments.get("command")
    return command if isinstance(command, str) and command.strip() else None


_ASSIGNMENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=.*$")


def _strip_shell_prefix(segment: str) -> str:
    """Return the first executable token in one shell command segment."""
    try:
        tokens = shlex.split(segment, posix=True)
    except ValueError:
        tokens = segment.strip().split()
    while tokens and (_ASSIGNMENT.match(tokens[0]) or tokens[0] in {"sudo", "env"}):
        tokens.pop(0)
    if not tokens:
        return ""
    token = tokens[0]
    if token.startswith("#"):
        return ""
    return token.rstrip(";&|").rsplit("/", 1)[-1]


def extract_command_names(command: str) -> tuple[str, ...]:
    """Find command names at every shell segment, including nested ``$()``.

    Shell quoting is intentionally handled only as far as needed to avoid
    splitting operators inside quotes.  This remains a heuristic parser.
    """
    names: list[str] = []
    segments: list[str] = []
    current: list[str] = []
    nested: list[str] = []
    substitution_depth = 0
    backtick_depth = 0
    quote: str | None = None
    escaped = False
    i = 0
    while i < len(command):
        char = command[i]

        if substitution_depth:
            if char == "\\" and not escaped:
                nested.append(char)
                escaped = True
                i += 1
                continue
            if escaped:
                nested.append(char)
                escaped = False
                i += 1
                continue
            if command.startswith("$(", i):
                nested.append("$(")
                substitution_depth += 1
                i += 2
                continue
            nested.append(char)
            if char == ")":
                substitution_depth -= 1
                if substitution_depth == 0:
                    names.extend(extract_command_names("".join(nested[:-1])))
                    nested = []
            i += 1
            continue

        if backtick_depth:
            if char == "\\" and not escaped:
                nested.append(char)
                escaped = True
                i += 1
                continue
            if escaped:
                nested.append(char)
                escaped = False
                i += 1
                continue
            if char == "`":
                backtick_depth -= 1
                if backtick_depth == 0:
                    names.extend(extract_command_names("".join(nested)))
                    nested = []
            else:
                nested.append(char)
            i += 1
            continue

        if escaped:
            current.append(char)
            escaped = False
        elif char == "\\" and quote != "'":
            current.append(char)
            escaped = True
        elif char == "`" and quote != "'":
            backtick_depth = 1
            nested = []
        elif command.startswith("$(", i) and quote != "'":
            substitution_depth = 1
            nested = []
            i += 1
        elif command.startswith("<<", i) and quote is None:
            heredoc_end = _heredoc_end(command, i)
            if heredoc_end is not None:
                declaration_end = command.find("\n", i)
                if declaration_end < 0:
                    current.append(command[i:])
                    i = len(command)
                    continue
                current.extend(command[i:declaration_end])
                current.append("\n")
                i = heredoc_end
                continue
        elif quote:
            current.append(char)
            if char == quote:
                quote = None
        elif char in {"'", '"'}:
            current.append(char)
            quote = char
        elif char in ";|&\n" and not (
            char == "&" and _is_redirection_ampersand(command, i, current)
        ):
            segments.append("".join(current))
            current = []
            if char == "|" and i + 1 < len(command) and command[i + 1] == "|":
                i += 1
            elif char == "&" and i + 1 < len(command) and command[i + 1] == "&":
                i += 1
        else:
            current.append(char)
        i += 1
    segments.append("".join(current))
    for segment in segments:
        segment = segment.lstrip()
        if segment.startswith("$("):
            continue
        if segment.startswith("`"):
            continue
        names.append(_strip_shell_prefix(segment))
    return tuple(name for name in names if name)


def _is_redirection_ampersand(command: str, index: int, current: list[str]) -> bool:
    """Return whether ``&`` is part of a shell redirection rather than a separator."""
    if index + 1 < len(command) and command[index + 1] == ">":
        return True
    previous = "".join(current).rstrip()
    return bool(previous and previous[-1] in "><")


def _heredoc_end(command: str, operator_index: int) -> int | None:
    """Find the position after a heredoc body, or ``None`` if no declaration exists."""
    line_end = command.find("\n", operator_index + 2)
    if line_end < 0:
        return None
    declaration = command[operator_index + 2 : line_end]
    strip_tabs = declaration.startswith("-")
    if strip_tabs:
        declaration = declaration[1:]
    declaration = declaration.lstrip(" \t")
    if not declaration:
        return None
    if declaration[0] in {"'", '"'}:
        quote = declaration[0]
        closing = declaration.find(quote, 1)
        if closing < 0:
            return None
        delimiter = declaration[1:closing]
    else:
        delimiter = declaration.split(None, 1)[0]
    if not delimiter:
        return None
    position = line_end + 1
    while position <= len(command):
        next_end = command.find("\n", position)
        line = command[position:] if next_end < 0 else command[position:next_end]
        candidate = line.lstrip("\t") if strip_tabs else line
        if candidate == delimiter:
            return len(command) if next_end < 0 else next_end + 1
        if next_end < 0:
            break
        position = next_end + 1
    return len(command)


def _result_for_entry(entry: Mapping[str, Any]) -> tuple[str | None, dict[str, Any]]:
    kind = entry.get("kind")
    message = _mapping(entry.get("message"))
    if message.get("role") == "tool":
        return (
            str(message.get("tool_call_id")) if message.get("tool_call_id") is not None else None,
            {**_json_object(message.get("content")), "_error": message.get("_error")},
        )
    if kind == "tool_result":
        data = _mapping(entry.get("data"))
        content = data.get("content", data.get("result", data))
        payload: dict[str, Any] = _json_object(content)
        if not payload and isinstance(content, str):
            payload = {"output": content}
        if "is_error" in data:
            payload["is_error"] = data.get("is_error")
        if entry.get("is_error") is True:
            payload["is_error"] = True
        return (
            str(data.get("tool_call_id")) if data.get("tool_call_id") is not None else None,
            payload,
        )
    return None, {}


def _is_failure(result: Mapping[str, Any]) -> bool:
    exit_code = result.get("exit_code")
    # None is an unknown/background result, deliberately neither success nor failure.
    nonzero = isinstance(exit_code, int) and exit_code != 0
    timed_out = result.get("timed_out") is True
    nested_result = _mapping(result.get("result"))
    marked = (
        bool(result.get("error"))
        or bool(nested_result.get("error"))
        or result.get("is_error") is True
        or bool(result.get("_error"))
    )
    return marked or nonzero or timed_out


def _summary(result: Mapping[str, Any]) -> str:
    output = result.get("output", result.get("content", ""))
    return _content_text(output).replace("\n", " ").strip()[:240]


def scan_session(session_id: str, session_root: Path) -> SessionScan:
    """Scan the effective branch of one current-layout session."""
    store = JsonlHistoryStore(session_root)
    entries = list(store.entries()) + list(store.annotations())
    results: dict[str, dict[str, Any]] = {}
    for entry in entries:
        call_id, result = _result_for_entry(entry)
        if call_id:
            results[call_id] = result
    calls: list[tuple[Mapping[str, Any], str, tuple[str, ...], str]] = []
    for entry in entries:
        message = _mapping(entry.get("message"))
        if message.get("role") != "assistant":
            continue
        tool_calls = message.get("tool_calls")
        if not isinstance(tool_calls, list):
            continue
        for call in tool_calls:
            if not isinstance(call, Mapping):
                continue
            command = _command_from_call(call)
            if command is not None:
                calls.append(
                    (entry, command, extract_command_names(command), str(call.get("id", "")))
                )
    call_counts: Counter[str] = Counter()
    failure_counts: Counter[str] = Counter()
    sessions: defaultdict[str, set[str]] = defaultdict(set)
    failures: list[FailureEvent] = []
    for entry, command, names, call_id in calls:
        result = results.get(call_id, {})
        failed = _is_failure(result)
        for name in names:
            call_counts[name] += 1
            sessions[name].add(session_id)
            if failed:
                failure_counts[name] += 1
        if failed:
            failures.append(
                FailureEvent(
                    session_id=session_id,
                    timestamp=_timestamp_text(entry.get("timestamp")),
                    command=command,
                    command_names=names,
                    exit_code=result.get("exit_code") if isinstance(result.get("exit_code"), int) else None,
                    timed_out=result.get("timed_out") is True,
                    error_marked=(
                        bool(result.get("error"))
                        or bool(_mapping(result.get("result")).get("error"))
                        or result.get("is_error") is True
                        or bool(result.get("_error"))
                    ),
                    output_summary=_summary(result),
                )
            )
    command_stats = tuple(
        CommandStat(name, call_counts[name], failure_counts[name], len(sessions[name]), name in COMMON_COMMANDS)
        for name in sorted(call_counts)
    )
    # Duration is defined by the history's earliest/latest timestamps, while
    # command counts use only the effective branch after rewind.
    timestamps: list[str] = []
    try:
        for line in (session_root / ".blade" / "history" / "session.jsonl").read_text(
            encoding="utf-8"
        ).splitlines():
            try:
                raw = json.loads(line)
            except json.JSONDecodeError:
                continue
            timestamp = _timestamp_text(raw.get("timestamp"))
            if timestamp:
                timestamps.append(timestamp)
    except OSError:
        timestamps = [_timestamp_text(entry.get("timestamp")) for entry in entries if entry.get("timestamp")]
    return SessionScan(session_id, tuple(timestamps), len(entries), command_stats, tuple(failures), tuple(s.command for s in command_stats if not s.common_command))


def _materialize_refs(value: Any, tool_results_dir: Path) -> Any:
    if isinstance(value, str) and value.startswith(FILE_REF_PREFIX):
        filename = value[len(FILE_REF_PREFIX) :]
        if filename and Path(filename).name == filename:
            path = tool_results_dir / filename
            try:
                return path.read_text(encoding="utf-8")
            except OSError:
                return value
        return value
    if isinstance(value, dict):
        return {key: _materialize_refs(item, tool_results_dir) for key, item in value.items()}
    if isinstance(value, list):
        return [_materialize_refs(item, tool_results_dir) for item in value]
    return value


def _copy_history(session_root: Path, destination: Path) -> int:
    history_dir = session_root / ".blade" / "history"
    source = history_dir / "session.jsonl"
    destination.parent.mkdir(parents=True, exist_ok=True)
    count = 0
    with source.open(encoding="utf-8") as src, destination.open("w", encoding="utf-8") as dst:
        for line in src:
            try:
                raw = json.loads(line)
            except json.JSONDecodeError:
                dst.write(line)
                continue
            dst.write(json.dumps(_materialize_refs(raw, history_dir / "tool-results"), ensure_ascii=False) + "\n")
            count += 1
    return count


def _duration(scan: SessionScan) -> float:
    parsed = [value for timestamp in scan.timestamps if (value := _parse_timestamp(timestamp)) is not None]
    if len(parsed) < 2:
        return 0.0
    return (max(parsed) - min(parsed)).total_seconds()


def _csv_cell(value: Any) -> Any:
    """Prevent spreadsheet applications from evaluating untrusted text as formulas."""
    if isinstance(value, str) and value.startswith(("=", "+", "-", "@")):
        return "'" + value
    return value


def _write_csvs(scans: Iterable[SessionScan], output: Path) -> None:
    failures = [failure for scan in scans for failure in scan.failures]
    with (output / "失败清单.csv").open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(["会话", "时间", "命令", "命令名", "退出码", "超时标记", "错误标记", "输出摘要"])
        for item in failures:
            writer.writerow(
                _csv_cell(value)
                for value in (
                    item.session_id,
                    item.timestamp,
                    item.command,
                    " ".join(item.command_names),
                    item.exit_code,
                    item.timed_out,
                    item.error_marked,
                    item.output_summary,
                )
            )
    aggregate: dict[str, list[Any]] = {}
    session_sets: defaultdict[str, set[str]] = defaultdict(set)
    for scan in scans:
        for stat in scan.command_stats:
            row = aggregate.setdefault(stat.command, [0, 0, stat.common_command])
            row[0] += stat.calls
            row[1] += stat.failures
            session_sets[stat.command].update({scan.session_id})
    with (output / "命令统计.csv").open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(["命令", "调用数", "失败数", "涉及会话数", "通用命令"])
        for command in sorted(aggregate):
            calls, failed, common = aggregate[command]
            writer.writerow([_csv_cell(command), calls, failed, len(session_sets[command]), common])


def _write_overview(
    scans: list[SessionScan],
    readable_scans: list[SessionScan],
    total: int,
    total_records: int,
    skipped_legacy: list[str],
    skipped_missing: list[str],
    skipped_parse_errors: list[str],
    output: Path,
) -> None:
    durations = [_duration(scan) for scan in readable_scans]
    duration_filtered = len(readable_scans) - len(scans)
    failures = [failure for scan in scans for failure in scan.failures]
    anomalous = {failure.session_id for failure in failures}
    unreadable = len(skipped_legacy) + len(skipped_missing) + len(skipped_parse_errors)
    median_duration = median(durations) if durations else 0
    lines = [
        "# 整体情况",
        "",
        f"## 1. 本批范围\n- 全部会话：{total}\n- 可读历史记录：{total_records}\n- 过滤后会话：{len(scans)}\n- 过滤后记录：{sum(scan.record_count for scan in scans)}\n- 时长（按全部可读会话）：最短 {min(durations, default=0):.0f} 秒，最长 {max(durations, default=0):.0f} 秒，中位数 {median_duration:.0f} 秒；≤1 分钟 {sum(value <= 60 for value in durations)} 个，1–5 分钟 {sum(60 < value <= FILTER_SECONDS for value in durations)} 个，超过 5 分钟 {sum(value > FILTER_SECONDS for value in durations)} 个。",
        "",
        f"## 2. 过滤链路说明\n全部会话 → 可读历史记录 {len(readable_scans)} 个；无法读取被跳过 {unreadable} 个（legacy 布局 {len(skipped_legacy)}、文件缺失 {len(skipped_missing)}、解析失败 {len(skipped_parse_errors)}）→ 按时长超过 5 分钟保留 {len(scans)} 个，时长不足被滤掉 {duration_filtered} 个 → 对有效分支做启发式扫描 → 标出 {len(anomalous)} 个包含失败信号的会话。扫描只读取历史，不写数据库、不发网络请求。",
        "",
        "## 3. 启发式规则说明\n失败信号来自结果错误标记、非零且非空的 `exit_code`、或 `timed_out` 标记；`exit_code: null` 既不算成功也不算失败。Bash 命令按 shell 分隔符、管道、命令替换和串联位置提取命令名，并将不在通用命令白名单中的命令标为待判断。规则可能漏掉复杂 shell 语法，通用命令白名单也不完整，因此标记只是线索，不是失败原因或语义结论。",
        "",
        f"## 4. 失败概览\n共记录 {len(failures)} 次失败信号；详细事实见 `启发式统计/失败清单.csv` 和 `启发式统计/命令统计.csv`。本层不做网络、超时、权限等原因分类。",
        "",
        "## 5. 异常信号\n- 失败信号：见失败清单。\n- 超时标记：按结果字段原样计数。\n- 同命令连续失败、AskUserQuestion 频繁、工具调用异常多：本层不下判断，保留原始会话供分析智能体核对。",
        "",
        "## 6. 会话索引\n| 会话 | 时长（秒） | 记录数 | 有无失败信号 |\n|---|---:|---:|---|",
    ]
    lines.extend(f"| {scan.session_id} | {_duration(scan):.0f} | {scan.record_count} | {'有' if scan.session_id in anomalous else '无'} |" for scan in sorted(scans, key=lambda item: item.session_id))
    if skipped_legacy or skipped_missing or skipped_parse_errors:
        lines.append("")
        if skipped_legacy:
            lines.append("跳过的历史遗留布局：" + ", ".join(sorted(skipped_legacy)))
        if skipped_missing:
            lines.append("跳过的文件缺失：" + ", ".join(sorted(skipped_missing)))
        if skipped_parse_errors:
            lines.append("跳过的解析失败：" + ", ".join(sorted(skipped_parse_errors)))
    (output / "整体情况.md").write_text("\n".join(lines) + "\n", encoding="utf-8")


def prepare_workspace(
    source_workspace: Path,
    output_workspace: Path,
    *,
    labels: Iterable[Mapping[str, Any]] = (),
    session_ids: Iterable[str] | None = None,
) -> PreparationResult:
    """Filter sessions and write a complete, human-readable analysis workspace."""
    source_workspace = Path(source_workspace).resolve()
    output_workspace = Path(output_workspace).resolve()
    if not source_workspace.is_dir():
        raise FileNotFoundError(f"源 workspace 不存在或不是目录：{source_workspace}")
    output_workspace.mkdir(parents=True, exist_ok=True)
    (output_workspace / "sessions").mkdir(exist_ok=True)
    for old_file in (output_workspace / "sessions").glob("*.jsonl"):
        old_file.unlink()
    stats_dir = output_workspace / "启发式统计"
    stats_dir.mkdir(exist_ok=True)
    label_payload = list(labels)
    (output_workspace / "已有标签.yaml").write_text(yaml.safe_dump(label_payload, allow_unicode=True, sort_keys=False), encoding="utf-8")
    allowed = {str(item) for item in session_ids} if session_ids is not None else None
    candidates = [
        path
        for path in source_workspace.iterdir()
        if path.is_dir()
        and not path.name.startswith(".")
        and path.resolve() != output_workspace
        and (allowed is None or path.name in allowed)
    ]
    scans: list[SessionScan] = []
    skipped_legacy: list[str] = []
    skipped_missing: list[str] = []
    skipped_parse_errors: list[str] = []
    readable_scans: list[SessionScan] = []
    total_records = 0
    for session_root in sorted(candidates, key=lambda item: item.name):
        current = session_root / ".blade" / "history" / "session.jsonl"
        legacy = session_root / ".agent" / "session.jsonl"
        if not current.exists():
            if legacy.exists():
                skipped_legacy.append(session_root.name)
            else:
                skipped_missing.append(session_root.name)
            continue
        try:
            scan = scan_session(session_root.name, session_root)
        except (OSError, ValueError, json.JSONDecodeError):
            skipped_parse_errors.append(session_root.name)
            continue
        total_records += scan.record_count
        readable_scans.append(scan)
        if _duration(scan) > FILTER_SECONDS:
            scans.append(scan)
            _copy_history(session_root, output_workspace / "sessions" / f"{session_root.name}.jsonl")
    _write_csvs(scans, stats_dir)
    _write_overview(scans, readable_scans, len(candidates), total_records, skipped_legacy, skipped_missing, skipped_parse_errors, output_workspace)
    return PreparationResult(source_workspace, output_workspace, len(candidates), len(scans), tuple(skipped_legacy), tuple(skipped_missing), tuple(skipped_parse_errors), total_records, sum(scan.record_count for scan in scans), tuple(scans))

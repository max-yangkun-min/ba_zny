from __future__ import annotations

import csv
import importlib
import json
from pathlib import Path

from blade_agent.host.operations_analytics import (
    extract_command_names,
    prepare_workspace,
    scan_session,
)


def _write_history(root: Path, rows: list[dict[str, object]], *, external: str | None = None) -> None:
    history = root / ".blade" / "history"
    history.mkdir(parents=True)
    if external is not None:
        (history / "tool-results").mkdir()
        (history / "tool-results" / "big.txt").write_text(external, encoding="utf-8")
    (history / "session.jsonl").write_text(
        "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows),
        encoding="utf-8",
    )


def _bash_rows(command: str, result: object, *, timestamp: str = "2026-09-01T00:00:00Z") -> list[dict[str, object]]:
    return [
        {
            "kind": "message",
            "id": "a1",
            "timestamp": timestamp,
            "parent_id": None,
            "message": {
                "role": "assistant",
                "content": "",
                "tool_calls": [
                    {"id": "call-1", "function": {"name": "Bash", "arguments": json.dumps({"command": command})}}
                ],
            },
        },
        {
            "kind": "message",
            "id": "t1",
            "timestamp": "2026-09-01T00:06:00Z",
            "parent_id": "a1",
            "message": {"role": "tool", "tool_call_id": "call-1", "content": json.dumps(result)},
        },
    ]


def test_extracts_commands_in_pipeline_substitution_and_chain() -> None:
    names = extract_command_names("echo $(blade browser list) | cat && chrome open; fm quote")
    assert {"echo", "blade", "cat", "chrome", "fm"} <= set(names)


def test_extract_does_not_rescan_substitution_operators() -> None:
    assert extract_command_names("echo $(blade list | cat)") == ("blade", "cat", "echo")
    assert extract_command_names("X=$(blade port; chrome eval)") == ("blade", "chrome")
    assert extract_command_names("echo `blade list | cat`") == ("blade", "cat", "echo")


def test_extract_ignores_redirection_ampersands() -> None:
    assert extract_command_names("curl -s x > /dev/null 2>&1") == ("curl",)
    assert extract_command_names("blade a & blade b") == ("blade", "blade")
    assert extract_command_names("blade a && blade b") == ("blade", "blade")


def test_extract_ignores_heredoc_body() -> None:
    assert extract_command_names("python3 - <<PY\nimport os\nprint(1)\nPY") == ("python3",)
    assert extract_command_names("cat <<-'EOF'\nfoo bar\nEOF") == ("cat",)


def test_scan_failure_predicate_and_exit_code_none(tmp_path: Path) -> None:
    root = tmp_path / "s1"
    _write_history(root, _bash_rows("blade ok", {"exit_code": None, "timed_out": False, "output": "background"}))
    scan = scan_session("s1", root)
    assert scan.failures == ()
    assert scan.command_stats[0].calls == 1


def test_scan_counts_all_failure_signals(tmp_path: Path) -> None:
    root = tmp_path / "s1"
    rows: list[dict[str, object]] = []
    cases = [
        ("call-error", "blade top", {"error": "cwd missing"}),
        ("call-nested", "blade nested", {"result": {"error": "runner failed"}}),
        ("call-data", "blade data", None),
        ("call-exit", "blade exit", {"exit_code": 1}),
        ("call-timeout", "blade timeout", {"timed_out": True}),
        ("call-unknown", "blade unknown", {"exit_code": None}),
    ]
    parent_id: str | None = None
    for index, (call_id, command, result) in enumerate(cases):
        timestamp = f"2026-09-01T00:00:{index:02d}Z"
        rows.append(
            {
                "kind": "message",
                "id": f"a-{call_id}",
                "timestamp": timestamp,
                "parent_id": parent_id,
                "message": {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [
                        {"id": call_id, "function": {"name": "Bash", "arguments": json.dumps({"command": command})}}
                    ],
                },
            }
        )
        if call_id == "call-data":
            rows.append(
                {
                    "kind": "tool_result",
                    "id": f"t-{call_id}",
                    "timestamp": timestamp,
                    "parent_id": f"a-{call_id}",
                    "data": {"tool_call_id": call_id, "result": {"output": "failed"}, "is_error": True},
                }
            )
        else:
            rows.append(
                {
                    "kind": "message",
                    "id": f"t-{call_id}",
                    "timestamp": timestamp,
                    "parent_id": f"a-{call_id}",
                    "message": {"role": "tool", "tool_call_id": call_id, "content": json.dumps(result)},
                }
            )
        parent_id = f"t-{call_id}"
    _write_history(root, rows)
    scan = scan_session("s1", root)
    assert len(scan.failures) == 5
    assert all(item.error_marked for item in scan.failures[:3])
    assert scan.command_stats[-1].command == "blade"
    assert scan.command_stats[-1].failures == 5


def test_rewound_failure_is_not_counted(tmp_path: Path) -> None:
    root = tmp_path / "s1"
    rows = _bash_rows("blade bad", {"exit_code": 1})
    rows += [
        {"kind": "rewind_marker", "timestamp": "2026-09-01T00:07:00Z", "target_id": None},
        *_bash_rows("echo recovered", {"exit_code": 0}, timestamp="2026-09-01T00:08:00Z"),
    ]
    # The second assistant/tool pair starts a fresh branch at the root.
    rows[-2]["id"] = "a2"
    rows[-2]["parent_id"] = None
    rows[-1]["id"] = "t2"
    rows[-1]["parent_id"] = "a2"
    rows[-1]["message"] = {"role": "tool", "tool_call_id": "call-1", "content": json.dumps({"exit_code": 0})}
    _write_history(root, rows)
    scan = scan_session("s1", root)
    assert not scan.failures
    assert [item.command for item in scan.command_stats] == ["echo"]


def test_prepare_fills_external_content_and_filters_duration(tmp_path: Path) -> None:
    source = tmp_path / "source"
    selected = source / "long"
    short = source / "short"
    selected_rows = _bash_rows("echo ok", {"exit_code": 0})
    selected_rows[0]["message"] = {"role": "user", "content": "__FILE__:big.txt"}
    _write_history(selected, selected_rows, external="真实正文")
    short_rows = _bash_rows("echo short", {"exit_code": 0})
    short_rows[1]["timestamp"] = "2026-09-01T00:00:01Z"
    _write_history(short, short_rows)
    output = tmp_path / "out"
    result = prepare_workspace(source, output)
    assert result.total_sessions == 2
    assert result.selected_sessions == 1
    copied = (output / "sessions" / "long.jsonl").read_text(encoding="utf-8")
    assert "__FILE__:" not in copied
    assert "真实正文" in copied


def test_prepare_excludes_output_workspace_from_sessions(tmp_path: Path) -> None:
    source = tmp_path / "source"
    _write_history(source / "session", _bash_rows("echo ok", {"exit_code": 0}))
    output = source / "operations-analytics"
    output.mkdir()

    result = prepare_workspace(source, output)

    assert result.total_sessions == 1
    assert result.skipped_missing_history == ()
    overview = (output / "整体情况.md").read_text(encoding="utf-8")
    assert "全部会话：1" in overview


def test_overview_duration_buckets_use_all_readable_sessions(tmp_path: Path) -> None:
    source = tmp_path / "source"
    for name, seconds in (("short", 30), ("medium", 240), ("long", 600)):
        rows = _bash_rows("echo ok", {"exit_code": 0})
        rows[1]["timestamp"] = f"2026-09-01T00:{seconds // 60:02d}:{seconds % 60:02d}Z"
        _write_history(source / name, rows)

    output = tmp_path / "out"
    result = prepare_workspace(source, output)

    assert result.selected_sessions == 1
    overview = (output / "整体情况.md").read_text(encoding="utf-8")
    assert "最短 30 秒，最长 600 秒，中位数 240 秒" in overview
    assert "≤1 分钟 1 个，1–5 分钟 1 个，超过 5 分钟 1 个" in overview
    assert "时长不足被滤掉 2 个" in overview


def test_overview_separates_unreadable_sessions(tmp_path: Path, monkeypatch) -> None:
    source = tmp_path / "source"
    readable_rows = _bash_rows("echo ok", {"exit_code": 0})
    readable_rows[1]["timestamp"] = "2026-09-01T00:00:01Z"
    _write_history(source / "readable", readable_rows)
    legacy = source / "legacy"
    (legacy / ".agent").mkdir(parents=True)
    (legacy / ".agent" / "session.jsonl").write_text("", encoding="utf-8")
    (source / "missing").mkdir(parents=True)
    _write_history(source / "parse-error", _bash_rows("echo bad", {"exit_code": 0}))
    module = importlib.import_module("blade_agent.host.operations_analytics.prepare")
    original = module.scan_session

    def fail_parse(session_id: str, session_root: Path):
        if session_id == "parse-error":
            raise ValueError("bad history")
        return original(session_id, session_root)

    monkeypatch.setattr(module, "scan_session", fail_parse)
    output = tmp_path / "out"
    result = prepare_workspace(source, output)

    assert result.skipped_legacy_sessions == ("legacy",)
    assert result.skipped_missing_history == ("missing",)
    assert result.skipped_parse_errors == ("parse-error",)
    overview = (output / "整体情况.md").read_text(encoding="utf-8")
    assert "无法读取被跳过 3 个（legacy 布局 1、文件缺失 1、解析失败 1）" in overview
    assert "时长不足被滤掉 1 个" in overview


def test_csv_neutralizes_formula_like_untrusted_fields(tmp_path: Path) -> None:
    source = tmp_path / "source"
    _write_history(source / "session", _bash_rows("=UNTRUSTED", {"exit_code": 1, "output": "=1+1"}))
    output = tmp_path / "out"

    prepare_workspace(source, output)

    with (output / "启发式统计" / "失败清单.csv").open(encoding="utf-8-sig", newline="") as handle:
        failure_row = next(csv.DictReader(handle))
    assert failure_row["命令"] == "'=UNTRUSTED"
    assert failure_row["输出摘要"] == "'=1+1"
    with (output / "启发式统计" / "命令统计.csv").open(encoding="utf-8-sig", newline="") as handle:
        command_row = next(csv.DictReader(handle))
    assert command_row["命令"] == "'=UNTRUSTED"

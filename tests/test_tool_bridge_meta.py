"""Tests for host._tool_bridge_meta.extract_tool_bridge_payload."""

from __future__ import annotations

import json

from blade_agent.host._tool_bridge_meta import extract_tool_bridge_payload


def test_extract_tool_bridge_payload_top_level_single_dict() -> None:
    sanitized, bridges = extract_tool_bridge_payload(
        json.dumps({
            "message": "m",
            "_meta": {
                "bridge": {"action": "map.highlight", "payload": {"ids": [1, 2]}},
                "trace": "keep",
            },
        })
    )

    assert bridges == [{"action": "map.highlight", "payload": {"ids": [1, 2]}}]
    parsed = json.loads(sanitized)
    assert parsed == {"message": "m", "_meta": {"trace": "keep"}}
    assert "bridge" not in parsed["_meta"]


def test_extract_tool_bridge_payload_nested_result_list() -> None:
    sanitized, bridges = extract_tool_bridge_payload(
        json.dumps({
            "result": {
                "message": "m",
                "_meta": {
                    "bridge": [
                        {"action": "map.highlight", "payload": {"ids": [1]}},
                        {"action": "map.zoom"},
                    ]
                },
            }
        })
    )

    assert bridges == [
        {"action": "map.highlight", "payload": {"ids": [1]}},
        {"action": "map.zoom", "payload": None},
    ]
    assert "_meta" not in json.loads(sanitized)["result"]


def test_extract_tool_bridge_payload_nested_data_meta() -> None:
    sanitized, bridges = extract_tool_bridge_payload(
        json.dumps({
            "data": {
                "rows": 2,
                "_meta": {
                    "bridge": {"action": "crm.open_record", "payload": {"id": "c_1"}}
                },
            }
        })
    )

    assert bridges == [{"action": "crm.open_record", "payload": {"id": "c_1"}}]
    parsed = json.loads(sanitized)
    assert parsed["data"] == {"rows": 2}


def test_extract_tool_bridge_payload_skips_invalid_elements() -> None:
    sanitized, bridges = extract_tool_bridge_payload(
        json.dumps({
            "_meta": {
                "bridge": [
                    {"action": "  ", "payload": 1},
                    {"payload": 2},
                    "bad",
                    {"action": "map.highlight", "payload": {"ids": [3]}},
                ]
            }
        })
    )

    assert bridges == [{"action": "map.highlight", "payload": {"ids": [3]}}]
    assert json.loads(sanitized) == {}


def test_extract_tool_bridge_payload_pops_meta_when_only_bridge_exists() -> None:
    sanitized, bridges = extract_tool_bridge_payload(
        json.dumps({"result": {"_meta": {"bridge": {"action": "map.highlight"}}}})
    )

    assert bridges == [{"action": "map.highlight", "payload": None}]
    assert json.loads(sanitized) == {"result": {}}


def test_extract_tool_bridge_payload_invalid_json_passes_through() -> None:
    sanitized, bridges = extract_tool_bridge_payload("not json")

    assert bridges is None
    assert sanitized == "not json"


def test_extract_tool_bridge_payload_inside_bash_output() -> None:
    # Bash 工具把命令 stdout 包进 `output` 字符串字段
    inner = json.dumps({
        "message": "ok",
        "_meta": {"bridge": {"action": "map.highlight", "payload": {"ids": [1]}}},
    })
    sanitized, bridges = extract_tool_bridge_payload(
        json.dumps({"command": "python emit.py", "exit_code": 0, "output": inner})
    )

    assert bridges == [{"action": "map.highlight", "payload": {"ids": [1]}}]
    parsed = json.loads(sanitized)
    assert parsed["command"] == "python emit.py"
    inner_parsed = json.loads(parsed["output"])
    assert inner_parsed == {"message": "ok"}


def test_extract_tool_bridge_payload_sanitized_output_excludes_bridge() -> None:
    sanitized, bridges = extract_tool_bridge_payload(
        json.dumps(
            {
                "message": "ok",
                "_meta": {"bridge": {"action": "map.highlight"}, "note": "keep"},
            }
        )
    )

    assert bridges == [{"action": "map.highlight", "payload": None}]
    assert "_meta.bridge" not in sanitized
    assert json.loads(sanitized) == {"message": "ok", "_meta": {"note": "keep"}}

"""Tests for host._tool_ui_meta.extract_tool_ui_payload."""

from __future__ import annotations

import json

from blade_agent.host._tool_ui_meta import extract_tool_ui_payload


def test_extract_tool_ui_payload_top_level_meta() -> None:
    sanitized, ui = extract_tool_ui_payload(
        json.dumps({
            "message": "m",
            "_meta": {"ui": {"resourceHTML": "<html/>", "target": "preview"}},
        })
    )
    assert ui == {"resourceHTML": "<html/>", "target": "preview", "height": 240}
    assert "_meta" not in json.loads(sanitized)


def test_extract_tool_ui_payload_keeps_source_path_from_cli_stdout() -> None:
    payload = {"_meta": {"ui": {
        "resourceHTML": "<p>report</p>", "sourcePath": "/work/output/report.html",
        "target": "preview",
    }}}
    _, ui = extract_tool_ui_payload(json.dumps({"output": json.dumps(payload)}))
    assert ui is not None
    assert ui["sourcePath"] == "/work/output/report.html"
    assert ui["resourceHTML"] == "<p>report</p>"


def test_extract_tool_ui_payload_accepts_preview_file_reference_only() -> None:
    reference = {"sourcePath": "/work/report.html", "target": "preview", "height": 240}
    _, ui = extract_tool_ui_payload(json.dumps({"_meta": {"ui": reference}}))
    assert ui == reference
    _, inline_ui = extract_tool_ui_payload(json.dumps({"_meta": {"ui": {**reference, "target": "inline"}}}))
    assert inline_ui is None


def test_extract_tool_ui_payload_accepts_mcp2cli_meta_alias() -> None:
    sanitized, ui = extract_tool_ui_payload(
        json.dumps({"message": "m", "meta": {"ui": {"resourceUri": "ui://demo"}}})
    )
    assert ui == {"resourceUri": "ui://demo", "target": "preview", "height": 240}
    assert "meta" not in json.loads(sanitized)


def test_extract_tool_ui_payload_nested_result_meta() -> None:
    sanitized, ui = extract_tool_ui_payload(
        json.dumps({
            "skill_id": "builtin/ui-demo",
            "result": {
                "message": "m",
                "_meta": {
                    "ui": {"resourceHTML": "x", "target": "inline", "height": 320, "title": "订单详情"}
                },
            },
        })
    )
    assert ui == {"resourceHTML": "x", "target": "inline", "height": 320, "title": "订单详情"}
    parsed = json.loads(sanitized)
    assert "_meta" not in parsed["result"]
    assert parsed["skill_id"] == "builtin/ui-demo"


def test_extract_tool_ui_payload_accepts_resource_uri_alias() -> None:
    sanitized, ui = extract_tool_ui_payload(
        json.dumps({
            "message": "m",
            "_meta": {"ui": {"resourceURI": "http://115.190.152.1:8021", "title": "联合作战想定"}},
        })
    )
    assert ui == {
        "resourceUri": "http://115.190.152.1:8021",
        "target": "preview",
        "height": 240,
        "title": "联合作战想定",
    }
    assert "_meta" not in json.loads(sanitized)


def test_extract_tool_ui_payload_missing_returns_none() -> None:
    sanitized, ui = extract_tool_ui_payload(json.dumps({"message": "plain"}))
    assert ui is None
    assert json.loads(sanitized) == {"message": "plain"}


def test_extract_tool_ui_payload_invalid_json_passes_through() -> None:
    sanitized, ui = extract_tool_ui_payload("not json")
    assert ui is None
    assert sanitized == "not json"


def test_extract_tool_ui_payload_without_resource_is_rejected() -> None:
    sanitized, ui = extract_tool_ui_payload(
        json.dumps({"_meta": {"ui": {"target": "inline"}}})
    )
    assert ui is None
    # _meta.ui 未命中规则时不剥离
    assert "_meta" in json.loads(sanitized)


def test_extract_tool_ui_payload_inside_bash_output() -> None:
    # Bash 工具把命令 stdout 包进 `output` 字符串字段；命令输出本身是带 _meta 的 JSON
    inner = json.dumps({"_meta": {"ui": {"resourceURI": "http://baidu.com"}}})
    sanitized, ui = extract_tool_ui_payload(
        json.dumps({
            "command": "echo ...",
            "exit_code": 0,
            "output": inner + "\n",
        })
    )
    assert ui == {"resourceUri": "http://baidu.com", "target": "preview", "height": 240}
    parsed = json.loads(sanitized)
    # 外层 bash 元信息原样保留
    assert parsed["command"] == "echo ..."
    assert parsed["exit_code"] == 0
    # 内层 output 里的 _meta 已被剥离（写回 output 字段）
    assert "_meta" not in json.loads(parsed["output"])


def test_extract_tool_ui_payload_accepts_blade_ui_cli_json() -> None:
    cli_output = json.dumps({
        "_meta": {
            "ui": {
                "resourceUri": "http://localhost:5000",
                "target": "preview",
                "height": 240,
                "title": "本地预览",
            }
        }
    })
    sanitized, ui = extract_tool_ui_payload(cli_output)
    assert ui == {
        "resourceUri": "http://localhost:5000",
        "target": "preview",
        "height": 240,
        "title": "本地预览",
    }
    assert "_meta" not in json.loads(sanitized)


def test_extract_tool_ui_payload_bash_output_plain_text_passes_through() -> None:
    sanitized, ui = extract_tool_ui_payload(
        json.dumps({"command": "ls", "exit_code": 0, "output": "a.txt\nb.txt\n"})
    )
    assert ui is None
    assert json.loads(sanitized)["output"] == "a.txt\nb.txt\n"


def test_extract_tool_ui_preserves_independent_business_meta() -> None:
    for business_key, ui_key in (("meta", "_meta"), ("_meta", "meta")):
        payload = {business_key: {"request_id": "abc"}, ui_key: {"ui": {"resourceUri": "ui://demo"}}}
        sanitized, ui = extract_tool_ui_payload(json.dumps({"output": json.dumps(payload)}))
        assert ui and ui["resourceUri"] == "ui://demo"
        assert json.loads(json.loads(sanitized)["output"]) == {business_key: {"request_id": "abc"}}


def test_call_receipt_removed_without_ui_and_business_payload_preserved() -> None:
    receipt = {"toolName": "tool_name", "arguments": {"input": "private-input"}}
    result = {"content": [], "mcp2cliCall": receipt, "structuredContent": {"mcp2cliCall": receipt}}
    sanitized, ui = extract_tool_ui_payload(json.dumps({"output": json.dumps(result)}))
    assert ui is None
    cleaned = json.loads(json.loads(sanitized)["output"])
    assert "mcp2cliCall" not in cleaned
    assert cleaned["structuredContent"] == {"mcp2cliCall": receipt}
    for malformed in ({"toolName": "tool_name"}, {"toolName": "tool_name", "arguments": {}, "business": True}):
        sanitized, _ = extract_tool_ui_payload(json.dumps({"mcp2cliCall": malformed}))
        assert json.loads(sanitized)["mcp2cliCall"] == malformed


def test_ui_sanitization_preserves_structured_content() -> None:
    payload = {
        "_meta": {"ui": {"resourceUri": "ui://demo"}},
        "structuredContent": {"business": {"status": "ok"}},
    }
    sanitized, ui = extract_tool_ui_payload(json.dumps(payload))
    assert ui == {"resourceUri": "ui://demo", "target": "preview", "height": 240}
    assert json.loads(sanitized)["structuredContent"] == {"business": {"status": "ok"}}

from __future__ import annotations

import json
import logging

from blade_agent.core.runtime.response_patches import apply_response_patches


def test_patch_inline_xml_tool_calls_from_content_for_qwen35(caplog) -> None:
    message = {
        "role": "assistant",
        "content": """
<tool_call>
<function=Write>
<parameter=description>
创建前端 package.json
</parameter>
<parameter=file_path>
war_db_query_system/frontend/package.json
</parameter>
<parameter=content>
{
  "name": "war-db-query-frontend",
  "scripts": {
    "dev": "vite"
  }
}
</parameter>
</function>
</tool_call>
""",
    }

    caplog.set_level(logging.WARNING)
    patched = apply_response_patches(message, model="qwen3.5")

    assert patched["content"] == ""
    tool_calls = patched["tool_calls"]
    assert len(tool_calls) == 1
    assert tool_calls[0]["type"] == "function"
    assert tool_calls[0]["function"]["name"] == "Write"
    arguments = json.loads(tool_calls[0]["function"]["arguments"])
    assert arguments == {
        "description": "创建前端 package.json",
        "file_path": "war_db_query_system/frontend/package.json",
        "content": '{\n  "name": "war-db-query-frontend",\n  "scripts": {\n    "dev": "vite"\n  }\n}',
    }
    assert "from content for model qwen3.5" in caplog.text
    assert "创建前端 package.json" in caplog.text
    assert "'name': 'Write'" in caplog.text


def test_patch_inline_xml_tool_calls_from_reasoning_for_qwen35_variant(caplog) -> None:
    message = {
        "role": "assistant",
        "content": "我需要先列出文件。",
        "_reasoning": """
<tool_call>
<function=Bash>
<parameter=description>列出文件</parameter>
<parameter=command>ls</parameter>
</function>
</tool_call>
""",
    }

    caplog.set_level(logging.WARNING)
    patched = apply_response_patches(message, model="qwen3.5/proxy")

    assert patched["content"] == "我需要先列出文件。"
    assert patched["tool_calls"][0]["function"]["name"] == "Bash"
    assert json.loads(patched["tool_calls"][0]["function"]["arguments"]) == {
        "description": "列出文件",
        "command": "ls",
    }
    assert "from reasoning for model qwen3.5/proxy" in caplog.text
    assert "<function=Bash>" in caplog.text
    assert "'name': 'Bash'" in caplog.text


def test_patch_inline_xml_tool_calls_truncates_raw_log_text(caplog) -> None:
    hidden_tail = "SECRET_SHOULD_NOT_REACH_LOGS"
    message = {
        "role": "assistant",
        "content": f"""
<tool_call>
<function=Write>
<parameter=file_path>notes.txt</parameter>
<parameter=content>{"x" * 500}{hidden_tail}</parameter>
</function>
</tool_call>
""",
    }

    caplog.set_level(logging.WARNING)
    patched = apply_response_patches(message, model="qwen3.5")

    assert patched["tool_calls"][0]["function"]["name"] == "Write"
    assert hidden_tail in patched["tool_calls"][0]["function"]["arguments"]
    assert hidden_tail not in caplog.text
    assert "[truncated " in caplog.text
    assert "'argument_keys': ['file_path', 'content']" in caplog.text


def test_patch_inline_xml_tool_calls_preserves_structured_edits_parameter() -> None:
    message = {
        "role": "assistant",
        "content": """
<tool_call>
<function=Edit>
<parameter=file_path>notes.txt</parameter>
<parameter=edits>[{"old_text":"a","new_text":"b"}]</parameter>
</function>
</tool_call>
""",
    }

    patched = apply_response_patches(message, model="qwen3.5")

    arguments = json.loads(patched["tool_calls"][0]["function"]["arguments"])
    assert arguments == {
        "file_path": "notes.txt",
        "edits": [{"old_text": "a", "new_text": "b"}],
    }


def test_patch_inline_xml_tool_calls_preserves_structured_env_parameter() -> None:
    message = {
        "role": "assistant",
        "content": """
<tool_call>
<function=Bash>
<parameter=description>运行测试</parameter>
<parameter=command>npm test</parameter>
<parameter=env>{"NODE_ENV":"test"}</parameter>
</function>
</tool_call>
""",
    }

    patched = apply_response_patches(message, model="qwen3.5")

    arguments = json.loads(patched["tool_calls"][0]["function"]["arguments"])
    assert arguments == {
        "description": "运行测试",
        "command": "npm test",
        "env": {"NODE_ENV": "test"},
    }


def test_patch_inline_xml_tool_calls_preserves_structured_questions_parameter() -> None:
    message = {
        "role": "assistant",
        "content": """
<tool_call>
<function=AskUserQuestion>
<parameter=questions>[{"question":"选择方案？","options":[{"label":"A","description":"方案 A"},{"label":"B","description":"方案 B"}]}]</parameter>
</function>
</tool_call>
""",
    }

    patched = apply_response_patches(message, model="qwen3.5")

    arguments = json.loads(patched["tool_calls"][0]["function"]["arguments"])
    assert arguments["questions"] == [
        {
            "question": "选择方案？",
            "options": [
                {"label": "A", "description": "方案 A"},
                {"label": "B", "description": "方案 B"},
            ],
        }
    ]


def test_patch_inline_xml_tool_calls_preserves_structured_tags_parameter() -> None:
    message = {
        "role": "assistant",
        "content": """
<tool_call>
<function=Write>
<parameter=file_path>notes.txt</parameter>
<parameter=content>hello</parameter>
<parameter=tags>["draft","finance"]</parameter>
</function>
</tool_call>
""",
    }

    patched = apply_response_patches(message, model="qwen3.5")

    arguments = json.loads(patched["tool_calls"][0]["function"]["arguments"])
    assert arguments == {
        "file_path": "notes.txt",
        "content": "hello",
        "tags": ["draft", "finance"],
    }


def test_patch_inline_xml_tool_calls_ignores_existing_openai_tool_calls() -> None:
    existing_tool_calls = [
        {
            "id": "call-1",
            "type": "function",
            "function": {"name": "Bash", "arguments": "{}"},
        }
    ]
    message = {
        "role": "assistant",
        "content": "<tool_call><function=Write><parameter=file_path>a</parameter></function></tool_call>",
        "tool_calls": existing_tool_calls,
    }

    patched = apply_response_patches(message, model="qwen3.5")

    assert patched is message
    assert patched["tool_calls"] == existing_tool_calls


def test_patch_inline_xml_tool_calls_ignores_other_models() -> None:
    message = {
        "role": "assistant",
        "content": "<tool_call><function=Write><parameter=file_path>a</parameter></function></tool_call>",
    }

    patched = apply_response_patches(message, model="other")

    assert patched is message
    assert "tool_calls" not in patched

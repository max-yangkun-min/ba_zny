from __future__ import annotations

from typing import Any

from blade_agent.core.runtime.response_patches import (
    ResponsePatchContext,
    ResponsePatchRule,
    apply_response_patches,
)


def test_apply_response_patches_supports_model_specific_rules() -> None:
    def patch(message: dict[str, Any], context: ResponsePatchContext) -> dict[str, Any]:
        return {**message, "patched_by": context.model}

    message = {"role": "assistant", "content": "hello"}
    rules = [
        ResponsePatchRule(
            name="test",
            model_names=frozenset({"custom-model"}),
            patch=patch,
        )
    ]

    assert apply_response_patches(message, model="vendor/custom-model", rules=rules) == {
        "role": "assistant",
        "content": "hello",
        "patched_by": "vendor/custom-model",
    }
    assert apply_response_patches(message, model="VENDOR/CUSTOM-MODEL:FAST", rules=rules) == {
        "role": "assistant",
        "content": "hello",
        "patched_by": "VENDOR/CUSTOM-MODEL:FAST",
    }
    assert apply_response_patches(message, model="other", rules=rules) is message


def test_apply_response_patches_default_rules_handle_qwen35_name_contains_inline_xml() -> None:
    message = {
        "role": "assistant",
        "content": """
<tool_call>
<function=Bash>
<parameter=description>列出文件</parameter>
<parameter=command>ls</parameter>
</function>
</tool_call>
""",
    }

    patched = apply_response_patches(message, model="qwen3.5/proxy")

    assert patched["content"] == ""
    assert patched["tool_calls"][0]["function"]["name"] == "Bash"

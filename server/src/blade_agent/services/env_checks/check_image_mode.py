"""检查 TOOL_RESULT_IMAGE_MODE 各模式兼容性及图片理解能力。

逐一探测 inline / user_message，分别验证：
1. API 是否接受该模式的请求格式
2. 模型是否真正理解了工具返回的图片内容（识别红色）
"""

from __future__ import annotations

from blade_agent.host.llm.config import EngineConfig

from ._common import (
    SIMPLE_TOOL,
    TINY_RED_PNG_B64,
    CheckResult,
    build_auth_headers,
    build_chat_url,
    check_vision_understanding,
    extract_finish_reason,
    extract_message_content,
    new_client,
    VISION_CHECK_MAX_TOKENS,
    VISION_CHECK_RETRY_MAX_TOKENS,
)


class _ProbeResult:
    """单个图片模式的探测结果。"""

    __slots__ = ("accepted", "understood", "response", "finish_reason", "used_retry_on_length")

    def __init__(
        self,
        accepted: bool,
        understood: bool,
        response: str,
        finish_reason: str = "",
        used_retry_on_length: bool = False,
    ):
        self.accepted = accepted
        self.understood = understood
        self.response = response
        self.finish_reason = finish_reason
        self.used_retry_on_length = used_retry_on_length


def _build_messages(mode: str) -> list[dict]:
    """根据图片模式构造 tool result + image 测试消息序列。"""
    image_part = {
        "type": "image_url",
        "image_url": {"url": f"data:image/png;base64,{TINY_RED_PNG_B64}"},
    }
    assistant_msg = {
        "role": "assistant",
        "content": None,
        "tool_calls": [
            {
                "id": "call_test",
                "type": "function",
                "function": {
                    "name": "get_weather",
                    "arguments": '{"city":"test"}',
                },
            }
        ],
    }
    follow_up = (
        "The tool returned a solid-color image. "
        "What color is it? Answer with ONLY one word: red or green."
    )
    if mode == "inline":
        return [
            {"role": "user", "content": "Read the screenshot and tell me its color."},
            assistant_msg,
            {
                "role": "tool",
                "tool_call_id": "call_test",
                "content": [
                    {"type": "text", "text": "Here is the screenshot:"},
                    image_part,
                ],
            },
            {"role": "user", "content": follow_up},
        ]
    # user_message
    return [
        {"role": "user", "content": "Read the screenshot and tell me its color."},
        assistant_msg,
        {
            "role": "tool",
            "tool_call_id": "call_test",
            "content": "Screenshot captured successfully.",
        },
        {
            "role": "user",
            "content": [
                {"type": "text", "text": f"Tool returned this image. {follow_up}"},
                image_part,
            ],
        },
    ]


async def _probe(cfg: EngineConfig, mode: str) -> _ProbeResult:
    """尝试用指定模式发送请求，返回详细探测结果。"""
    def _payload(max_tokens: int) -> dict[str, object]:
        return {
            "model": cfg.model,
            "messages": _build_messages(mode),
            "tools": SIMPLE_TOOL,
            "max_tokens": max_tokens,
            "temperature": 0,
        }

    try:
        used_retry = False
        async with new_client() as client:
            resp = await client.post(
                build_chat_url(cfg),
                json=_payload(VISION_CHECK_MAX_TOKENS),
                headers=build_auth_headers(cfg),
            )
            resp.raise_for_status()
            data = resp.json()
            content = extract_message_content(data)
            finish_reason = extract_finish_reason(data)
            understood = check_vision_understanding(content) if content else False
            if finish_reason == "length" and (not content or not understood):
                used_retry = True
                retry_resp = await client.post(
                    build_chat_url(cfg),
                    json=_payload(VISION_CHECK_RETRY_MAX_TOKENS),
                    headers=build_auth_headers(cfg),
                )
                retry_resp.raise_for_status()
                data = retry_resp.json()
                content = extract_message_content(data)
                finish_reason = extract_finish_reason(data)

        understood = check_vision_understanding(content) if content else False
        return _ProbeResult(
            accepted=True,
            understood=understood,
            response=content.strip(),
            finish_reason=finish_reason,
            used_retry_on_length=used_retry,
        )
    except Exception:
        return _ProbeResult(accepted=False, understood=False, response="")


async def run(cfg: EngineConfig) -> CheckResult:
    current = (
        cfg.tool_result_image_mode.value
        if hasattr(cfg.tool_result_image_mode, "value")
        else str(cfg.tool_result_image_mode)
    )
    config: dict[str, object] = {
        "TOOL_RESULT_IMAGE_MODE": current,
        "SUPPORTS_VISION": cfg.supports_vision,
    }

    if not cfg.supports_vision:
        return ("skip", "SUPPORTS_VISION=false，图片模式检查跳过", config, "")
    if current == "disabled":
        return ("skip", "图片模式为 disabled，跳过兼容性检查", config, "")
    if not cfg.base_url or not cfg.model:
        return ("skip", "BASE_URL 或 MODEL_ID 未配置，跳过", config, "")

    # 探测两种模式
    modes_to_test = ["inline", "user_message"]
    results: dict[str, _ProbeResult] = {}
    for mode in modes_to_test:
        results[mode] = await _probe(cfg, mode)

    accepted = [m for m in modes_to_test if results[m].accepted]
    understood = [m for m in modes_to_test if results[m].understood]

    config["mode_details"] = {
        m: {
            "accepted": results[m].accepted,
            "understood": results[m].understood,
            "response": results[m].response,
            "finish_reason": results[m].finish_reason,
            "used_retry_on_length": results[m].used_retry_on_length,
        }
        for m in modes_to_test
    }

    cur_result = results.get(current)

    # 构造摘要
    summary_parts = []
    for m in modes_to_test:
        r = results[m]
        if not r.accepted:
            tag = "不支持"
        elif r.understood:
            tag = "支持且理解图片"
        else:
            tag = f"接受请求但未识别颜色（回复: {r.response or '空'}）"
        marker = " (当前)" if m == current else ""
        summary_parts.append(f"{m}: {tag}{marker}")
    summary = "；".join(summary_parts)

    # 判定结果
    if cur_result and cur_result.accepted and cur_result.understood:
        return ("pass", summary, config, "")

    if cur_result and cur_result.accepted and not cur_result.understood:
        if understood:
            rec = f"当前 {current} 模式下模型未能理解图片，建议切换为 {understood[0]}"
        else:
            rec = "模型在所有模式下均未能正确识别图片颜色，图片相关功能可能不可靠"
        return ("warn", summary, config, rec)

    # 当前模式 API 都不接受
    if accepted:
        if understood:
            rec = f"当前 {current} 不可用，建议改为 {understood[0]}（已验证图片理解）"
        else:
            rec = f"当前 {current} 不可用，建议改为 {accepted[0]}（API 接受但图片理解未验证）"
    else:
        rec = "inline 和 user_message 均不可用，建议设置 TOOL_RESULT_IMAGE_MODE=disabled"
    return ("fail", summary, config, rec)

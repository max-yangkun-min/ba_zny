"""检查模型是否支持多模态图片输入，并验证图片理解能力。

发送一张纯红色图片，判定逻辑：
- API 拒绝请求 (400/422) → fail（不支持图片格式）
- 返回空内容 → fail（接受了格式但未处理）
- 返回内容但未提及 red → warn（接受图片但可能未真正理解）
- 返回内容且包含 red → pass（真正具备视觉理解能力）
"""

from __future__ import annotations

import httpx

from blade_agent.host.llm.config import EngineConfig

from ._common import (
    TINY_RED_PNG_B64,
    CheckResult,
    build_auth_headers,
    build_chat_url,
    check_vision_understanding,
    new_client,
)


async def run(cfg: EngineConfig) -> CheckResult:
    config: dict[str, object] = {
        "SUPPORTS_VISION": cfg.supports_vision,
        "MODEL_ID": cfg.model,
    }
    if not cfg.supports_vision:
        return ("skip", "SUPPORTS_VISION=false，跳过检查", config, "")
    if not cfg.base_url or not cfg.model:
        return ("skip", "BASE_URL 或 MODEL_ID 未配置，跳过", config, "")

    payload = {
        "model": cfg.model,
        "messages": [
            {
                "role": "user",
                "content": [
                    {
                        "type": "text",
                        "text": (
                            "This is a solid color image. "
                            "What color is it? Answer with ONLY one word: red or green."
                        ),
                    },
                    {
                        "type": "image_url",
                        "image_url": {"url": f"data:image/png;base64,{TINY_RED_PNG_B64}"},
                    },
                ],
            }
        ],
        "max_tokens": 20,
        "temperature": 0,
    }
    try:
        async with new_client() as client:
            resp = await client.post(
                build_chat_url(cfg),
                json=payload,
                headers=build_auth_headers(cfg),
            )
            resp.raise_for_status()
            data = resp.json()
        content = (data.get("choices") or [{}])[0].get("message", {}).get("content", "")
        config["model_response"] = content
        if not content:
            return (
                "fail",
                "模型返回空内容，可能不支持图片输入",
                config,
                "设置 SUPPORTS_VISION=false 或更换支持视觉的模型",
            )
        if check_vision_understanding(content):
            return ("pass", f"模型正确识别图片颜色为红色（回复: {content.strip()}）", config, "")
        return (
            "warn",
            f"模型接受了图片但未正确识别颜色（回复: {content.strip()}, 期望包含 red）",
            config,
            "模型可能不具备真正的视觉理解能力，图片相关功能可能不可靠",
        )
    except httpx.HTTPStatusError as exc:
        code = exc.response.status_code
        if code in (400, 422):
            return (
                "fail",
                f"API 返回 {code}，模型不支持图片输入",
                config,
                "设置 SUPPORTS_VISION=false 以禁用图片输入，或更换支持视觉的模型",
            )
        return ("fail", f"请求失败: HTTP {code}", config, "检查模型 API 是否正常")
    except Exception as exc:
        return ("fail", f"请求失败: {exc}", config, "检查模型 API 是否正常")

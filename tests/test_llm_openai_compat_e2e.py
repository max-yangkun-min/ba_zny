"""E2E tests for the OpenAI-compatible LLM adapter.

These tests hit real remote models and are skipped by default.
Enable them with:

    BLADE_E2E_OPENAI_COMPAT=1 uv run pytest tests/test_llm_openai_compat_e2e.py
"""

from __future__ import annotations

import os

import pytest

from blade_agent.core.config import EngineConfig, LLMProfile
from blade_agent.core.llm import chat_completion

_E2E_ENABLED = os.getenv("BLADE_E2E_OPENAI_COMPAT") == "1"

DEFAULT_MINIMAX_MODEL = "minimax/minimax-m2.5"
DEFAULT_KIMI_MODEL = "moonshotai/kimi-k2.5"
DEFAULT_GLM_MODEL = "z-ai/glm-4.6"
DEFAULT_QWEN_TEXT_MODEL = "qwen/qwen3-32b"
DEFAULT_QWEN_VISION_MODEL = "qwen/qwen3.5-397b-a17b"
DEFAULT_IMAGE_URL = "https://dummyimage.com/32x32/ff0000/ff0000.png"


def _require_e2e_profile() -> LLMProfile:
    if not _E2E_ENABLED:
        pytest.skip("Set BLADE_E2E_OPENAI_COMPAT=1 to run real model E2E tests")
    try:
        return EngineConfig().create_profile()
    except Exception as exc:  # pragma: no cover
        pytest.skip(f"E2E config unavailable: {exc}")


def _profile_for_model(model: str) -> LLMProfile:
    base = _require_e2e_profile()
    return LLMProfile(
        model=model,
        api_base=base.api_base,
        api_key=base.api_key,
        extra_headers=base.extra_headers,
        drop_params=base.drop_params,
    )


@pytest.mark.asyncio
@pytest.mark.e2e
@pytest.mark.parametrize(
    ("model", "prompt"),
    [
        (
            os.getenv("BLADE_E2E_MODEL_MINIMAX", DEFAULT_MINIMAX_MODEL),
            "只回答 1+1 等于几。",
        ),
        (
            os.getenv("BLADE_E2E_MODEL_KIMI", DEFAULT_KIMI_MODEL),
            "只回答 1+1 等于几。",
        ),
        (
            os.getenv("BLADE_E2E_MODEL_GLM", DEFAULT_GLM_MODEL),
            "只回答 1+1 等于几。",
        ),
        (
            os.getenv("BLADE_E2E_MODEL_QWEN_TEXT", DEFAULT_QWEN_TEXT_MODEL),
            "只回答 1+1 等于几。",
        ),
    ],
)
async def test_reasoning_models_return_thinking(model: str, prompt: str):
    result = await chat_completion(
        _profile_for_model(model),
        [{"role": "user", "content": prompt}],
    )

    assert result.get("content"), model
    assert result.get("_reasoning"), model
    assert result.get("_reasoning_details"), model
    assert not result.get("tool_calls"), model


@pytest.mark.asyncio
@pytest.mark.e2e
async def test_qwen_vision_model_accepts_multimodal_image():
    model = os.getenv("BLADE_E2E_MODEL_QWEN_VISION", DEFAULT_QWEN_VISION_MODEL)
    image_url = os.getenv("BLADE_E2E_IMAGE_URL", DEFAULT_IMAGE_URL)

    result = await chat_completion(
        _profile_for_model(model),
        [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "这张图片主要是什么颜色？只回答颜色。"},
                    {"type": "image_url", "image_url": {"url": image_url}},
                ],
            }
        ],
    )

    content = result.get("content", "")
    assert content, model
    assert any(color in content.lower() for color in ("红", "red")), content
    assert result.get("_reasoning"), model
    assert result.get("_reasoning_details"), model

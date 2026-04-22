"""环境检查服务 — 每个检查项一个模块，统一注册。"""

from __future__ import annotations

from collections.abc import Awaitable, Callable

from blade_agent.host.llm.config import EngineConfig
from blade_agent.host.vibe_coding import VibeCodingSettings

from ._common import CheckResult
from . import (
    check_image_mode,
    check_local_registry,
    check_model_api,
    check_sandbox_image,
    check_sandbox_registries,
    check_tool_call,
    check_tool_call_stream,
    check_tool_choice_forced,
    check_vision,
)

__all__ = ["CHECK_SPECS", "CheckResult", "make_runners"]

# (check_id, display_name, related_env_vars)
CHECK_SPECS: list[tuple[str, str, list[str]]] = [
    ("model_api", "模型 API 可用性", ["BASE_URL", "API_KEY", "MODEL_ID"]),
    ("tool_call", "Tool Call 基础支持", ["BASE_URL", "API_KEY", "MODEL_ID"]),
    ("tool_call_stream", "流式 Tool Call", ["BASE_URL", "API_KEY", "MODEL_ID"]),
    ("tool_choice_forced", "tool_choice 强制指定", ["BASE_URL", "API_KEY", "MODEL_ID"]),
    ("vision", "多模态图片输入", ["BASE_URL", "MODEL_ID", "SUPPORTS_VISION"]),
    ("image_mode", "工具结果图片模式", ["TOOL_RESULT_IMAGE_MODE", "SUPPORTS_VISION"]),
    ("sandbox_image", "沙箱镜像", ["SANDBOX_ENABLED", "SANDBOX_IMAGE"]),
    ("local_registry", "本地包代理", ["SANDBOX_LOCAL_REGISTRY"]),
    ("sandbox_registries", "沙箱包源", ["SANDBOX_PIP_INDEX_URL", "SANDBOX_NPM_CONFIG_REGISTRY"]),
]

CHECK_ORDER = [cid for cid, _, _ in CHECK_SPECS]

CheckRunner = Callable[[EngineConfig, VibeCodingSettings], Awaitable[CheckResult]]


def make_runners() -> dict[str, CheckRunner]:
    """返回 check_id → runner 映射。runner 签名统一为 (cfg, vibe) -> CheckResult。"""
    return {
        "model_api": lambda c, _v: check_model_api.run(c),
        "tool_call": lambda c, _v: check_tool_call.run(c),
        "tool_call_stream": lambda c, _v: check_tool_call_stream.run(c),
        "tool_choice_forced": lambda c, _v: check_tool_choice_forced.run(c),
        "vision": lambda c, _v: check_vision.run(c),
        "image_mode": lambda c, _v: check_image_mode.run(c),
        "sandbox_image": lambda c, _v: check_sandbox_image.run(c),
        "local_registry": lambda c, _v: check_local_registry.run(c),
        "sandbox_registries": lambda _c, v: check_sandbox_registries.run(v),
    }

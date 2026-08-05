"""环境检查服务 — 每个检查项一个模块，统一注册。"""

from __future__ import annotations

from collections.abc import Awaitable, Callable

from blade_agent.host.llm.config import EngineConfig
from blade_agent.host.network_env import NetworkEnv

from ._common import CheckResult
from . import (
    check_context_window,
    check_image_mode,
    check_model_api,
    check_sandbox_image,
    check_sandbox_registries,
    check_tool_call,
    check_tool_call_stream,
    check_vision,
)

__all__ = ["CHECK_SPECS", "CheckResult", "make_runners"]

# (check_id, display_name, related_env_vars)
CHECK_SPECS: list[tuple[str, str, list[str]]] = [
    ("model_api", "模型:API可用性", ["BASE_URL", "API_KEY", "MODEL_ID"]),
    ("tool_call", "模型:支持基础工具调用", ["BASE_URL", "API_KEY", "MODEL_ID"]),
    ("tool_call_stream", "模型:支持流式工具调用", ["BASE_URL", "API_KEY", "MODEL_ID"]),
    ("vision", "模型:支持多模态", ["BASE_URL", "MODEL_ID", "SUPPORTS_VISION"]),
    ("image_mode", "模型:支持工具结果包含多模态", ["TOOL_RESULT_IMAGE_MODE", "SUPPORTS_VISION"]),
    (
        "context_window",
        "模型:最大上下文长度(对模型服务会产生压力，请手动启动检测)",
        ["BASE_URL", "API_KEY", "MODEL_ID", "CONTEXT_WINDOW"],
    ),
    ("sandbox_image", "沙盒:镜像检查", ["SANDBOX_IMAGE"]),
    ("sandbox_registries", "沙盒:自定义依赖源检查", ["SANDBOX_PIP_INDEX_URL", "SANDBOX_NPM_CONFIG_REGISTRY"]),
]

# 默认批量环境检查顺序（手动项不放入此列表）
CHECK_ORDER = [
    "model_api",
    "tool_call",
    "tool_call_stream",
    "vision",
    "image_mode",
    "sandbox_image",
    "sandbox_registries",
]

CheckRunner = Callable[[EngineConfig], Awaitable[CheckResult]]


def make_runners(
    *,
    network_env: NetworkEnv = NetworkEnv.OFFLINE,
) -> dict[str, CheckRunner]:
    """返回 check_id → runner 映射。"""
    return {
        "model_api": check_model_api.run,
        "tool_call": check_tool_call.run,
        "tool_call_stream": check_tool_call_stream.run,
        "vision": check_vision.run,
        "image_mode": check_image_mode.run,
        "context_window": check_context_window.run,
        "sandbox_image": check_sandbox_image.run,
        "sandbox_registries": lambda config: check_sandbox_registries.run(
            config,
            network_env=network_env,
        ),
    }

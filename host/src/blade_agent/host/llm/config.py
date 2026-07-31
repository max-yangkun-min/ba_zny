"""Host-side LLM configuration helpers."""

from __future__ import annotations

import json
import logging
import os
import time as _time
from dataclasses import dataclass, field, replace
from enum import StrEnum
from pathlib import Path
from typing import Any

import httpx
from dotenv import load_dotenv
from pydantic import AliasChoices, Field, field_validator
from pydantic_settings import BaseSettings

from blade_agent.core.runtime.types import LLMRequestConfig

from .compat import ThinkingRequestFormatSetting

logger = logging.getLogger(__name__)
USER_ID_HEADER = "X-User-ID"


class ToolResultImageMode(StrEnum):
    """工具结果中图片的呈现方式。"""

    INLINE = "inline"
    """图片作为 image_url 直接嵌入 tool message content（Anthropic 原生支持）。"""

    USER_MESSAGE = "user_message"
    """图片作为紧跟 tool message 的 user message 注入（OpenAI 兼容方案）。"""

    DISABLED = "disabled"
    """不返回图片，仅返回文本占位。"""


def _find_env_file() -> Path | None:
    current = Path(__file__).resolve().parent
    while current != current.parent:
        candidate = current / ".env"
        if candidate.is_file():
            return candidate
        if (current / ".git").exists():
            return None
        current = current.parent
    return None


_env_path = _find_env_file()
if _env_path:
    load_dotenv(_env_path)


def get_ssl_verify() -> bool:
    value = os.environ.get("SSL_VERIFY", "false").strip().lower()
    return value in {"true", "1", "yes", "on"}


_BACKEND_CACHE_TTL = 600  # 10 分钟后重新探测
_backend_cache: dict[str, tuple[str, float]] = {}


def detect_backend(base_url: str, api_key: str = "") -> str:
    """Probe ``/v1/models`` to detect the backend family."""
    if not base_url or "openrouter.ai" in base_url.lower():
        return ""

    cached = _backend_cache.get(base_url)
    if cached is not None:
        value, ts = cached
        if (_time.monotonic() - ts) < _BACKEND_CACHE_TTL:
            return value

    headers: dict[str, str] = {}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    url = f"{base_url.rstrip('/')}/models"
    now = _time.monotonic()
    try:
        response = httpx.get(
            url,
            timeout=5,
            verify=get_ssl_verify(),
            headers=headers,
        )
        data = response.json()
        owned_by = (data.get("data") or [{}])[0].get("owned_by", "")
        owned_by_lower = str(owned_by).lower()
        if "sglang" in owned_by_lower:
            _backend_cache[base_url] = ("sglang", now)
            return "sglang"
        if "vllm" in owned_by_lower:
            _backend_cache[base_url] = ("vllm", now)
            return "vllm"
    except Exception as exc:
        logger.debug("Backend detection failed for %s: %s", base_url, exc)
    _backend_cache[base_url] = ("", now)
    return ""


_TOOL_CALL_CHECK_TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "AskUserQuestion",
            "description": "Ask the user a question.",
            "parameters": {
                "type": "object",
                "properties": {
                    "questions": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "question": {"type": "string"},
                                "options": {
                                    "type": "array",
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "label": {"type": "string"},
                                            "description": {"type": "string"},
                                        },
                                        "required": ["label", "description"],
                                    },
                                },
                            },
                            "required": ["question", "options"],
                        },
                    }
                },
                "required": ["questions"],
            },
        },
    },
]


_tool_call_verified: dict[str, bool] = {}


def verify_tool_call(base_url: str, model: str, api_key: str = "") -> bool:
    """发送一次带 tools 的请求，验证模型返回的 tool call arguments 是合法 JSON。

    结果按 (base_url, model) 缓存，同一进程内不会重复探测。
    """
    cache_key = f"{base_url}|{model}"
    if cache_key in _tool_call_verified:
        return _tool_call_verified[cache_key]

    if not base_url or not model:
        return True  # 无法检测，放行

    headers: dict[str, str] = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    payload = json.dumps({
        "model": model,
        "messages": [{"role": "user", "content": "Use AskUserQuestion to ask which task: A, B, or C."}],
        "tools": _TOOL_CALL_CHECK_TOOLS,
        "tool_choice": "auto",
        "temperature": 0,
    })

    url = f"{base_url.rstrip('/')}/chat/completions"
    try:
        response = httpx.post(
            url,
            content=payload,
            headers=headers,
            timeout=30,
            verify=get_ssl_verify(),
        )
        response.raise_for_status()
        data = response.json()
        tool_calls = (data.get("choices") or [{}])[0].get("message", {}).get("tool_calls")
        if not tool_calls:
            logger.warning("Tool call verification: model did not return any tool calls")
            _tool_call_verified[cache_key] = False
            return False
        for tc in tool_calls:
            raw = tc.get("function", {}).get("arguments", "")
            json.loads(raw)
        _tool_call_verified[cache_key] = True
        return True
    except json.JSONDecodeError as exc:
        logger.error(
            "Tool call verification FAILED for model '%s': arguments are not valid JSON — %s",
            model,
            exc,
        )
        _tool_call_verified[cache_key] = False
        return False
    except Exception as exc:
        logger.warning("Tool call verification skipped: %s", exc)
        return True  # 网络问题等不阻塞启动


@dataclass(frozen=True, slots=True)
class LLMProfile:
    model: str
    # Blade 内部使用的稳定路由 ID；发送给 Provider 的请求体仍使用 model。
    config_id: str = ""
    api_base: str = ""
    api_key: str = ""
    model_auth_mode: str = "auto"
    extra_headers: dict[str, str] = field(default_factory=dict)
    drop_params: bool = False
    provider_order: list[str] = field(default_factory=list)
    enable_thinking: bool = True
    thinking_request_format: ThinkingRequestFormatSetting = "auto"
    backend: str = ""
    context_window: int = 0
    context_window_source: str = ""
    supports_vision: bool = True
    model_capabilities_resolved: bool = False
    tool_result_image_mode: str = "user_message"
    request_timeout_seconds: float = 300.0
    # 管理员显式选定的方言 id；"auto" 表示按服务指纹推断（仅作为默认值）。
    dialect: str = "auto"
    # 统一推理档位；空表示只用 enable_thinking 的开/关语义。
    reasoning_level: str = ""
    reasoning_effort_map: dict[str, str | None] = field(default_factory=dict)
    supports_developer_role: bool | None = None
    supports_reasoning_effort: bool | None = None
    # None 表示跟随方言默认；False 表示服务拒绝 stream_options.include_usage。
    supports_stream_usage: bool | None = None
    # 运行时可改的请求参数，避免为改一个字段重启 Server。
    max_tokens: int | None = None
    max_tokens_field: str = "auto"
    temperature: float | None = None
    top_p: float | None = None
    send_tool_choice: bool | None = None
    tool_choice: str = "omit"
    # 应对代理魔改的自由覆盖，直接并入请求体。
    extra_body: dict[str, Any] = field(default_factory=dict)

    def with_request(self, config: LLMRequestConfig | None = None) -> LLMProfile:
        if config is None:
            return self
        headers = dict(self.extra_headers)
        if config.extra_headers:
            headers.update(config.extra_headers)
        backend = self.backend
        model_capabilities_resolved = self.model_capabilities_resolved
        if config.model and config.model != self.model:
            backend = ""
            model_capabilities_resolved = False
        return replace(
            self,
            model=config.model or self.model,
            enable_thinking=(
                self.enable_thinking
                if config.enable_thinking is None
                else config.enable_thinking
            ),
            reasoning_level=(
                self.reasoning_level
                if config.reasoning_level is None
                else config.reasoning_level
            ),
            extra_headers=headers,
            backend=backend,
            model_capabilities_resolved=model_capabilities_resolved,
            api_key=config.api_key or self.api_key,
        )


class EngineConfig(BaseSettings):
    _DEFAULT_COMPACTION_RATIO = 0.75

    model: str = Field(default="", validation_alias=AliasChoices("MODEL_ID", "model"))
    model_config_id: str = Field(default="", validation_alias="model_config_id")
    api_key: str = Field(default="", validation_alias=AliasChoices("API_KEY", "api_key"))
    base_url: str = Field(default="", validation_alias=AliasChoices("BASE_URL", "base_url"))
    provider_headers: dict[str, str] = Field(
        default_factory=dict,
        description="Provider 级公共请求头。",
        validation_alias="provider_headers",
    )
    model_auth_mode: str = Field(default="auto", validation_alias="model_auth_mode")
    agent_name: str = Field(
        default="Blade Agent",
        description="智能体对外自称名称，会注入系统提示词。",
        validation_alias=AliasChoices("AGENT_NAME", "agent_name"),
    )
    agent_identity: str = Field(
        default="",
        description="补充说明智能体是谁、服务谁、应如何介绍自己。",
        validation_alias=AliasChoices("AGENT_IDENTITY", "agent_identity"),
    )
    drop_params: bool = Field(
        default=False,
        validation_alias=AliasChoices("DROP_PARAMS", "drop_params"),
    )
    helicone_api_key: str = Field(
        default="",
        validation_alias=AliasChoices("HELICONE_API_KEY", "helicone_api_key"),
    )
    provider_order: str = Field(
        default="",
        validation_alias=AliasChoices("PROVIDER_ORDER", "provider_order"),
    )
    max_turns: int = Field(
        default=300,
        validation_alias=AliasChoices("AGENT_MAX_TURNS", "MAX_TURNS", "max_turns"),
    )
    llm_request_timeout_seconds: float = Field(
        default=300.0,
        gt=0,
        description="单轮 LLM 流式请求超时秒数，与 Agent 总运行时限无关。",
        validation_alias=AliasChoices(
            "LLM_REQUEST_TIMEOUT_SECONDS", "llm_request_timeout_seconds"
        ),
    )
    enable_thinking: bool = Field(
        default=True,
        validation_alias=AliasChoices("ENABLE_THINKING", "enable_thinking"),
    )
    thinking_request_format: ThinkingRequestFormatSetting = Field(
        default="auto",
        validation_alias=AliasChoices(
            "THINKING_REQUEST_FORMAT",
            "thinking_request_format",
        ),
    )
    llm_backend: str = Field(
        default="",
        validation_alias=AliasChoices("LLM_BACKEND", "llm_backend"),
    )
    fast_model: str = Field(
        default="",
        validation_alias=AliasChoices("FAST_MODEL", "fast_model"),
    )
    fast_base_url: str = Field(
        default="",
        validation_alias=AliasChoices("FAST_BASE_URL", "fast_base_url"),
    )
    fast_api_key: str = Field(
        default="",
        validation_alias=AliasChoices("FAST_API_KEY", "fast_api_key"),
    )
    sandbox_image: str = Field(
        default="registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:latest",
        validation_alias=AliasChoices("SANDBOX_IMAGE", "sandbox_image"),
    )
    sandbox_pip_index_url: str = Field(
        default="",
        validation_alias=AliasChoices("SANDBOX_PIP_INDEX_URL", "sandbox_pip_index_url"),
    )
    sandbox_npm_config_registry: str = Field(
        default="",
        validation_alias=AliasChoices(
            "SANDBOX_NPM_CONFIG_REGISTRY",
            "sandbox_npm_config_registry",
        ),
    )
    sandbox_max_pipe_capture_bytes: int = Field(
        default=10 * 1024 * 1024,
        ge=1,
        description=(
            "本地沙盒子进程每条 stdout/stderr 管道最多缓冲的原始字节数（渐进分配）；"
            "超限则终止子进程，防止无界内存。"
        ),
        validation_alias=AliasChoices(
            "SANDBOX_MAX_PIPE_CAPTURE_BYTES",
            "sandbox_max_pipe_capture_bytes",
        ),
    )
    sandbox_daemon_enabled: bool = Field(
        default=False,
        description="是否启用基于 blade daemon 的沙盒常驻服务方案。",
        validation_alias=AliasChoices(
            "BLADE_SANDBOX_DAEMON_ENABLED",
            "sandbox_daemon_enabled",
        ),
    )
    sandbox_browser_mirror_enabled: bool = Field(
        default=False,
        description=(
            "浏览器镜像功能总开关：开启后沙盒创建时注入并启动 browserd、放宽 seccomp，"
            "前端可实时围观并接管沙盒内浏览器。默认关闭，对现有行为零影响。"
        ),
        validation_alias=AliasChoices(
            "BLADE_SANDBOX_BROWSER_MIRROR_ENABLED",
            "sandbox_browser_mirror_enabled",
        ),
    )
    sandbox_browser_seccomp: str = Field(
        default="unconfined",
        description=(
            "浏览器镜像开启时给沙盒应用的 seccomp 设置（security_opt: seccomp=<值>）。"
            "空串=用 daemon 默认。默认 unconfined 是老 Docker+新内核代际错配下的必要绕行，"
            "根治办法是升级宿主 Docker≥23 后改为正规 profile 路径。"
        ),
        validation_alias=AliasChoices(
            "BLADE_SANDBOX_BROWSER_SECCOMP",
            "sandbox_browser_seccomp",
        ),
    )
    sandbox_browser_persist_profile: bool = Field(
        default=False,
        description=(
            "浏览器登录态持久化：开启后沙盒内 Chrome profile 指向用户持久家目录"
            "（~/.blade/browser-profile），持久沙盒跨会话/重建保留登录态，受 TTL 硬上限约束。"
            "默认关闭（临时 profile，容器销毁即丢）。从属总开关 sandbox_browser_mirror_enabled。"
        ),
        validation_alias=AliasChoices(
            "BLADE_SANDBOX_BROWSER_PERSIST_PROFILE",
            "sandbox_browser_persist_profile",
        ),
    )
    sandbox_browser_profile_ttl: str = Field(
        default="168h",
        description=(
            "持久 profile 有效期（Go duration 格式，如 168h）。从首次创建时刻起算的硬上限，"
            "超龄整目录清除重建——登录态第二天在、明年不在。0 或空 = 永不过期（不推荐）。"
        ),
        validation_alias=AliasChoices(
            "BLADE_SANDBOX_BROWSER_PROFILE_TTL",
            "sandbox_browser_profile_ttl",
        ),
    )
    memory_config_path: str = Field(
        default="",
        validation_alias=AliasChoices("BLADE_MEMORY_CONFIG", "memory_config_path"),
    )
    enable_html_render_tool: bool = Field(
        default=False,
        validation_alias=AliasChoices(
            "BLADE_ENABLE_HTML_RENDER_TOOL",
            "enable_html_render_tool",
        ),
    )
    compaction_ratio: float = Field(
        default=_DEFAULT_COMPACTION_RATIO,
        validation_alias=AliasChoices("COMPACTION_RATIO", "compaction_ratio"),
    )
    context_window: int = Field(
        default=0,
        description="Context window size in tokens. 0 = auto-detect from model name.",
        validation_alias=AliasChoices("CONTEXT_WINDOW", "context_window"),
    )
    supports_vision: bool = Field(
        default=True,
        description="模型是否支持图片输入。默认 true。",
        validation_alias=AliasChoices("SUPPORTS_VISION", "supports_vision"),
    )
    vision_baseline: bool | None = Field(
        default=None,
        description=(
            "服务级图片能力默认值，供目录之外的未知模型回退。"
            "server 启动会把默认模型的目录结论合进 supports_vision，"
            "该字段保留合并前的服务级默认；None 表示直接沿用 supports_vision。"
        ),
        validation_alias=AliasChoices("vision_baseline"),
    )
    tool_result_image_mode: ToolResultImageMode = Field(
        default=ToolResultImageMode.USER_MESSAGE,
        description=(
            "Read 工具读取图片时的处理方式: "
            "inline=嵌入 tool message, "
            "user_message=追加 user message（OpenAI 兼容默认值）, "
            "disabled=仅返回文本占位。"
        ),
        validation_alias=AliasChoices("TOOL_RESULT_IMAGE_MODE", "tool_result_image_mode"),
    )
    dialect: str = Field(
        default="auto",
        description="显式选定的服务方言 id；auto 表示按服务指纹推断。",
        validation_alias=AliasChoices("MODEL_DIALECT", "dialect"),
    )
    reasoning_level: str = Field(
        default="",
        description="统一推理档位 minimal/low/medium/high/xhigh/max；空表示只用开关。",
        validation_alias=AliasChoices("REASONING_LEVEL", "reasoning_level"),
    )
    reasoning_effort_map: dict[str, str | None] = Field(
        default_factory=dict,
        description="应用内思考档位到 Provider 实际取值的覆盖映射。",
        validation_alias="reasoning_effort_map",
    )
    supports_developer_role: bool | None = Field(
        default=None,
        validation_alias="supports_developer_role",
    )
    supports_reasoning_effort: bool | None = Field(
        default=None,
        validation_alias="supports_reasoning_effort",
    )
    supports_stream_usage: bool | None = Field(
        default=None,
        description="None 跟随方言默认；False 表示服务拒绝 stream_options.include_usage。",
        validation_alias="supports_stream_usage",
    )
    max_tokens: int = Field(
        default=0,
        ge=0,
        description="单次响应的最大 token 数，0 表示不发送该参数。",
        validation_alias=AliasChoices("MAX_TOKENS", "max_tokens"),
    )
    max_tokens_field: str = Field(
        default="auto",
        description="max_tokens 使用的字段名：auto/max_tokens/max_completion_tokens。",
        validation_alias=AliasChoices("MAX_TOKENS_FIELD", "max_tokens_field"),
    )
    temperature: float | None = Field(
        default=None,
        description="采样温度，留空表示不发送该参数。",
        validation_alias=AliasChoices("TEMPERATURE", "temperature"),
    )
    top_p: float | None = Field(
        default=None,
        description="核采样阈值，留空表示不发送该参数。",
        validation_alias=AliasChoices("TOP_P", "top_p"),
    )
    send_tool_choice: bool = Field(
        default=False,
        description="是否显式发送 tool_choice=auto；部分服务的思考模式会拒绝该参数。",
        validation_alias=AliasChoices("SEND_TOOL_CHOICE", "send_tool_choice"),
    )
    tool_choice: str = Field(
        default="omit",
        description="工具选择字段：omit/auto/required/none。",
        validation_alias="tool_choice",
    )
    extra_body: dict[str, Any] = Field(
        default_factory=dict,
        description="并入请求体的自由覆盖，用于应对代理对请求的改写。",
        validation_alias=AliasChoices("LLM_EXTRA_BODY", "extra_body"),
    )

    @field_validator("dialect")
    @classmethod
    def _validate_dialect(cls, value: str) -> str:
        from .compat import DIALECTS

        normalized = (value or "auto").strip() or "auto"
        if normalized != "auto" and normalized not in DIALECTS:
            raise ValueError(f"未知的服务方言: {normalized}")
        return normalized

    @field_validator("reasoning_level")
    @classmethod
    def _validate_reasoning_level(cls, value: str) -> str:
        from .compat import normalize_reasoning_level

        normalized = (value or "").strip()
        if normalized and normalize_reasoning_level(normalized) is None:
            raise ValueError(f"未知的推理档位: {normalized}")
        return normalized

    @field_validator("max_tokens_field")
    @classmethod
    def _validate_max_tokens_field(cls, value: str) -> str:
        normalized = (value or "auto").strip() or "auto"
        if normalized not in {"auto", "max_tokens", "max_completion_tokens"}:
            raise ValueError(f"未知的 max_tokens 字段名: {normalized}")
        return normalized

    @field_validator("tool_choice")
    @classmethod
    def _validate_tool_choice(cls, value: str) -> str:
        normalized = (value or "omit").strip() or "omit"
        if normalized not in {"omit", "auto", "required", "none"}:
            raise ValueError("tool_choice is invalid")
        return normalized

    @field_validator("extra_body", mode="before")
    @classmethod
    def _validate_extra_body(cls, value: Any) -> dict[str, Any]:
        if value in (None, ""):
            return {}
        if isinstance(value, str):
            try:
                value = json.loads(value)
            except json.JSONDecodeError as exc:
                raise ValueError(f"请求体覆盖不是合法 JSON：{exc.msg}") from exc
        if not isinstance(value, dict):
            raise ValueError("请求体覆盖必须是 JSON 对象")
        return value

    @field_validator("compaction_ratio", mode="before")
    @classmethod
    def _validate_compaction_ratio(cls, value: Any) -> float:
        if value in (None, ""):
            return cls._DEFAULT_COMPACTION_RATIO
        try:
            ratio = float(value)
        except (TypeError, ValueError):
            logger.warning(
                "COMPACTION_RATIO=%r 非法，回退默认值 %s",
                value,
                cls._DEFAULT_COMPACTION_RATIO,
            )
            return cls._DEFAULT_COMPACTION_RATIO
        if not 0 <= ratio < 1:
            logger.warning(
                "COMPACTION_RATIO=%r 超出范围 [0, 1)，回退默认值 %s",
                value,
                cls._DEFAULT_COMPACTION_RATIO,
            )
            return cls._DEFAULT_COMPACTION_RATIO
        return ratio

    def _resolve_auto_model(self) -> str:
        """When MODEL_ID is 'auto', discover a deterministic chat model.

        Filters by ``kind == "chat"`` when the provider returns it (e.g.
        llm-gateway); otherwise excludes explicitly marked ASR models.
        """
        if self.model.lower() != "auto":
            return self.model
        if not self.base_url:
            logger.warning("MODEL_ID=auto but BASE_URL is empty, cannot discover model")
            return self.model
        try:
            base = self.base_url.rstrip("/")
            headers: dict[str, str] = {}
            if self.api_key:
                headers["Authorization"] = f"Bearer {self.api_key}"
            resp = httpx.get(
                f"{base}/models",
                headers=headers,
                timeout=5,
                verify=get_ssl_verify(),
            )
            if resp.status_code != 200:
                logger.warning("MODEL_ID=auto: /models returned %s", resp.status_code)
                return self.model
            data = resp.json().get("data", [])
            chat_ids = sorted(
                m["id"].strip()
                for m in data
                if isinstance(m, dict)
                and m.get("kind") == "chat"
                and isinstance(m.get("id"), str)
                and m["id"].strip()
            )
            if chat_ids:
                logger.info("MODEL_ID=auto resolved to '%s' (chat)", chat_ids[0])
                return chat_ids[0]
            all_ids = sorted(
                m["id"].strip() if isinstance(m, dict) else m.strip()
                for m in data
                if (
                    isinstance(m, dict)
                    and isinstance(m.get("id"), str)
                    and m["id"].strip()
                    and str(m.get("kind", "")).strip().lower() != "asr"
                )
                or (isinstance(m, str) and m.strip())
            )
            if all_ids:
                logger.info("MODEL_ID=auto resolved to '%s' (first available)", all_ids[0])
                return all_ids[0]
        except Exception:
            logger.debug("Auto model discovery failed", exc_info=True)
        logger.warning("MODEL_ID=auto but no models discovered from %s", self.base_url)
        return self.model

    @property
    def gateway_mode(self) -> bool:
        """Legacy-compatible Blade Gateway detection for session PAT auth."""
        if self.model_auth_mode != "auto":
            return self.model_auth_mode == "current_user"
        key = self.api_key.strip()
        return not key or key.startswith("sk-blade-")

    @property
    def effective_model_auth_mode(self) -> str:
        if self.model_auth_mode != "auto":
            return self.model_auth_mode
        return "current_user" if self.gateway_mode else "fixed_key"

    @field_validator("model_auth_mode")
    @classmethod
    def _validate_model_auth_mode(cls, value: str) -> str:
        if value not in {"auto", "current_user", "fixed_key", "none"}:
            raise ValueError("model_auth_mode is invalid")
        return value

    def create_profile(self, *, probe_service: bool = True) -> LLMProfile:
        """Build one profile snapshot.

        ``probe_service=False`` builds it without touching the network. Callers
        that only need to *show* what a request would look like must use it:
        with a fixed key the probing path bills a real chat completion, and with
        per-user PATs there is no credential available outside a request.
        """
        provider_list = [
            provider.strip()
            for provider in self.provider_order.split(",")
            if provider.strip()
        ]
        if self.model.lower() == "auto" and probe_service:
            self.model = self._resolve_auto_model()
        backend = self.llm_backend
        if not backend and probe_service:
            backend = detect_backend(self.base_url, self.api_key)
        if backend:
            logger.info("LLM backend detected: %s", backend)
        # Gateway mode is authenticated with a user PAT at request time. Profile
        # creation has no session/user context, so probing chat completions here
        # would send an unauthenticated model request and bypass that policy.
        if (
            probe_service
            and not self.gateway_mode
            and not verify_tool_call(self.base_url, self.model, self.api_key)
        ):
            logger.error(
                "Model '%s' at '%s' produces invalid tool call JSON — "
                "agent may malfunction at runtime",
                self.model,
                self.base_url,
            )
        from .app_identity import build_app_identity_headers

        extra_headers = build_app_identity_headers()
        extra_headers.update(self.provider_headers)

        context_window = self._resolve_context_window(
            model=self.model,
            base_url=self.base_url,
            api_key=self.api_key,
            probe_service=probe_service,
        )
        context_window_source = self._resolve_context_window_source(context_window)
        return LLMProfile(
            model=self.model,
            config_id=self.model_config_id or self.model,
            api_base=self.base_url,
            api_key=self.api_key,
            model_auth_mode=self.effective_model_auth_mode,
            extra_headers=extra_headers,
            drop_params=self.drop_params,
            provider_order=provider_list,
            enable_thinking=self.enable_thinking,
            thinking_request_format=self.thinking_request_format,
            backend=backend,
            context_window=context_window,
            context_window_source=context_window_source,
            supports_vision=self.supports_vision,
            tool_result_image_mode=self.tool_result_image_mode,
            request_timeout_seconds=self.llm_request_timeout_seconds,
            **self._request_param_fields(),
        )

    def _request_param_fields(self) -> dict[str, Any]:
        """Runtime-editable request parameters shared by every profile."""
        return {
            "dialect": self.dialect,
            "reasoning_level": self.reasoning_level,
            "reasoning_effort_map": dict(self.reasoning_effort_map),
            "supports_developer_role": self.supports_developer_role,
            "supports_reasoning_effort": self.supports_reasoning_effort,
            "supports_stream_usage": self.supports_stream_usage,
            "max_tokens": self.max_tokens or None,
            "max_tokens_field": self.max_tokens_field,
            "temperature": self.temperature,
            "top_p": self.top_p,
            "send_tool_choice": self.send_tool_choice,
            "tool_choice": self.tool_choice,
            "extra_body": dict(self.extra_body),
        }

    def fast_profile(self, *, probe_service: bool = True) -> LLMProfile:
        if not self.fast_model:
            return self.create_profile(probe_service=probe_service)

        base_profile = self.create_profile(probe_service=probe_service)
        fast_base = self.fast_base_url or self.base_url
        backend = base_profile.backend if fast_base == self.base_url else ""
        context_window = self._resolve_context_window(
            model=self.fast_model,
            base_url=fast_base,
            api_key=self.fast_api_key or self.api_key,
            probe_service=probe_service,
        )
        context_window_source = self._resolve_context_window_source(context_window)
        fast_api_key = self.fast_api_key or self.api_key
        fast_auth_mode = (
            "fixed_key" if self.fast_api_key.strip() else base_profile.model_auth_mode
        )
        # 主模型的方言、token 字段、采样与 extra_body 是模型级配置，只有
        # 快速模型与主模型同名同端点时才可继承；否则交给 LLMProfile 默认值
        # 按快速模型自动解析，避免把 DeepSeek 专属参数发给 Qwen 这类错配。
        same_target = self.fast_model == self.model and fast_base == self.base_url
        request_params: dict[str, Any] = (
            {**self._request_param_fields(), "reasoning_level": ""} if same_target else {}
        )
        return LLMProfile(
            model=self.fast_model,
            config_id=self.fast_model,
            api_base=fast_base,
            api_key=fast_api_key,
            model_auth_mode=fast_auth_mode,
            extra_headers=dict(base_profile.extra_headers),
            drop_params=base_profile.drop_params,
            provider_order=list(base_profile.provider_order),
            enable_thinking=False,
            thinking_request_format=base_profile.thinking_request_format,
            backend=backend,
            context_window=context_window,
            context_window_source=context_window_source,
            supports_vision=self.supports_vision,
            tool_result_image_mode=self.tool_result_image_mode,
            request_timeout_seconds=self.llm_request_timeout_seconds,
            **request_params,
        )

    def _resolve_context_window_source(self, resolved_context_window: int) -> str:
        if self.context_window > 0:
            return "configured"
        if resolved_context_window > 0:
            return "discovered"
        return ""

    def _resolve_context_window(
        self,
        *,
        model: str,
        base_url: str,
        api_key: str,
        probe_service: bool = True,
    ) -> int:
        if self.context_window > 0:
            return self.context_window
        if not probe_service:
            return 0
        try:
            from .model_capabilities import fetch_model_capabilities

            models = fetch_model_capabilities(
                base_url=base_url,
                api_key=api_key,
                timeout=3,
            )
        except Exception:
            logger.debug("Model context window discovery failed", exc_info=True)
            return 0
        if models is None:
            return 0
        context_window = models.context_window(model)
        if context_window is not None:
            return context_window
        return 0

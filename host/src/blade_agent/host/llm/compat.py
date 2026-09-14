"""Compatibility rules for OpenAI-compatible models.

The dialect of an OpenAI-compatible service is expressed as data, not as a chain
of ``if`` statements on the base URL.  Deployments behind an offline gateway or
several proxies cannot be identified by URL at all, so URL matching is only a
*suggestion* used when an administrator first registers a model.  The request
path always consumes an already resolved dialect id.
"""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from typing import Any, Literal

ThinkingRequestFormat = Literal[
    "none",
    "openai_reasoning_effort",
    "openrouter_reasoning",
    "deepseek_thinking",
    "together_reasoning",
    "zai_thinking",
    "qwen_enable_thinking",
    "sglang_chat_template",
]
ThinkingRequestFormatSetting = Literal[
    "auto",
    "none",
    "openai_reasoning_effort",
    "openrouter_reasoning",
    "deepseek_thinking",
    "together_reasoning",
    "zai_thinking",
    "qwen_enable_thinking",
    "sglang_chat_template",
]
ReplayReasoningMode = Literal["keep", "textify", "drop"]

# 关闭思考有四种互不相同的语义，必须在配置里显式区分，否则「关掉了还在思考」
# 无法从配置上判断是服务端行为还是我们没关。
#
# - ``disable``：发送明确的关闭开关（``thinking.type=disabled``、
#   ``enable_thinking=false`` 等）。服务端被告知不要思考，是真关。
# - ``effort_none``：接口仍处于开启状态，只是请求最低强度（``effort=none``）。
#   服务端可以合法地继续返回 reasoning，强制思考的服务会直接拒绝。
# - ``omit``：不发送任何思考相关字段。服务端默认是什么就是什么，无法保证关闭。
# - ``unsupported``：服务端明确拒绝关闭（例如强制思考的端点）。不应提供关闭选项。
ThinkingOffMode = Literal["disable", "effort_none", "omit", "unsupported"]

# 面向管理员的业务说明，用于界面标记「关」到底关掉了什么。
THINKING_OFF_MODE_LABELS: dict[ThinkingOffMode, str] = {
    "disable": "关闭（服务端收到明确关闭指令）",
    "effort_none": "关闭（仅请求最低思考强度，可能仍有思考）",
    "omit": "不发送关闭参数（无法保证关闭）",
    "unsupported": "服务端强制思考，无法关闭",
}

ReasoningLevel = Literal["off", "minimal", "low", "medium", "high", "xhigh", "max"]

# Ordered from the shallowest to the deepest reasoning request.
REASONING_LEVELS: tuple[ReasoningLevel, ...] = (
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
)

MaxTokensField = Literal["max_completion_tokens", "max_tokens"]
_NO_EFFORT_OVERRIDE = object()


def normalize_reasoning_level(value: Any) -> ReasoningLevel | None:
    """Accept a level name and return it, or ``None`` when unusable."""
    if not isinstance(value, str):
        return None
    normalized = value.strip().lower()
    if normalized in REASONING_LEVELS:
        return normalized  # type: ignore[return-value]
    return None


@dataclass(frozen=True, slots=True)
class OpenAICompat:
    family: str = "default"
    thinking_request_format: ThinkingRequestFormat = "none"
    # 与 thinking_request_format 不同：它描述「关」这一侧的行为，而不是开启时用哪套格式。
    # 空值表示沿用 thinking_request_format 推导出的默认关法（见 off_mode）。
    thinking_off_mode: ThinkingOffMode | None = None
    reasoning_fields: tuple[str, ...] = (
        "reasoning",
        "reasoning_content",
        "reasoning_text",
        "thinking",
    )
    reasoning_details_fields: tuple[str, ...] = ("reasoning_details",)
    max_tokens_field: MaxTokensField = "max_completion_tokens"
    supports_developer_role: bool = True
    supports_stream_usage: bool = True
    supports_image_input: bool = False
    allow_data_url: bool = True
    tool_result_image_mode: str = "user_message"
    requires_reasoning_replay: bool = False
    replay_reasoning_mode: ReplayReasoningMode = "keep"
    # 历史回放时除 reasoning 外是否写入 reasoning_content（OpenRouter、Kimi/DeepSeek
    # 官方等在开启 thinking 后校验 tool_calls 轮次必须有该字段；与 thinking 请求体
    # 用哪套格式无关，避免仅匹配 openrouter.ai 时漏掉官方 Base URL）。
    replay_assistant_reasoning_content: bool = False
    # OpenRouter 对加密/摘要思考块要求原样回放 reasoning_details，尤其是工具调用轮次。
    replay_reasoning_details: bool = False
    normalize_tool_call_id: bool = False
    # 支持的推理档位 → 供应商实际接受的取值，按由浅到深排列；空表示只有开/关。
    thinking_levels: tuple[tuple[ReasoningLevel, str], ...] = ()
    # 部分服务在开启思考后拒绝 tool_choice（DeepSeek 思考模式即如此）。
    supports_tool_choice: bool = True
    # 带 tool_calls 的 assistant 消息 content 不能是 null，只能是空字符串。
    requires_assistant_content_for_tool_calls: bool = True
    # tool_call_id 的长度上限，超过时统一改写请求与回放中的引用。
    tool_call_id_max_length: int | None = None

    def supported_reasoning_levels(self) -> tuple[ReasoningLevel, ...]:
        """Levels this dialect can express; empty means on/off only."""
        if not self.thinking_levels:
            return ()
        levels = {level for level, _ in self.thinking_levels}
        return tuple(level for level in REASONING_LEVELS if level in levels)

    def effort_for(self, level: ReasoningLevel | None) -> str | None:
        """Translate a portable level into the value this dialect accepts.

        Unsupported levels fall back to the nearest supported one, so a portable
        agent policy never breaks just because a model exposes fewer levels.
        """
        if level is None or level == "off" or not self.thinking_levels:
            return None
        mapping = dict(self.thinking_levels)
        if level in mapping:
            return mapping[level]
        supported = [
            item for item in self.supported_reasoning_levels() if item != "off"
        ]
        if not supported:
            return None
        target = REASONING_LEVELS.index(level)
        # 距离相同时选更深的一档：用户要的是"至少这么多思考"。
        nearest = min(
            supported,
            key=lambda item: (
                abs(REASONING_LEVELS.index(item) - target),
                -REASONING_LEVELS.index(item),
            ),
        )
        return mapping[nearest]

    @property
    def off_mode(self) -> ThinkingOffMode:
        """How this dialect turns thinking off, independent of how it turns it on.

        Derived from the request format when not set explicitly, so existing
        dialect definitions keep working while gaining a readable answer for
        "did we actually tell the service to stop thinking?".
        """
        if self.thinking_off_mode is not None:
            return self.thinking_off_mode
        # 发布尔/枚举开关的格式是真关。
        if self.thinking_request_format in {
            "deepseek_thinking",
            "zai_thinking",
            "together_reasoning",
            "qwen_enable_thinking",
            "sglang_chat_template",
        }:
            return "disable"
        # 只有 effort 一个旋钮的格式，关就是要求最低强度。
        if self.thinking_request_format in {
            "openai_reasoning_effort",
            "openrouter_reasoning",
        }:
            return "effort_none"
        # 没有可用的开关参数，只能不表态。
        return "omit"

    @property
    def off_supported(self) -> bool:
        """Whether a "turn thinking off" option can be offered to users.

        只有真能发出关闭指令的模式才算支持：``omit`` 不发送任何字段，
        用户会以为关了而服务端行为照旧；``unsupported`` 是服务端拒绝。
        直接看 ``off_mode`` 而不是再判 ``thinking_request_format``，否则
        显式配了 ``thinking_off_mode="omit"`` 的模型级覆盖会被漏掉。
        """
        return self.off_mode in {"disable", "effort_none"}

    def build_thinking_params(
        self,
        enabled: bool,
        level: ReasoningLevel | None = None,
        effort_override: str | None | object = _NO_EFFORT_OVERRIDE,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        """Compile the portable thinking switch into this dialect's request.

        ``level`` is optional: without it the caller only expressed on/off, and we
        must not invent an effort value — proxies reject efforts they do not know.
        """
        extra_body: dict[str, Any] = {}
        kwargs: dict[str, Any] = {}

        if level == "off":
            enabled = False
        if effort_override is not _NO_EFFORT_OVERRIDE:
            if effort_override is None:
                enabled = False
                effort = None
            else:
                effort = str(effort_override)
        else:
            effort = self.effort_for(level) if enabled else None

        # 关闭请求先按 off_mode 分开，再套各格式的字段名。这样「真关」和
        # 「仅最低强度」不会因为共用一段 if-else 而被写成同一个请求。
        if not enabled:
            if self.off_mode == "disable":
                self._apply_disable_switch(extra_body)
            elif self.off_mode == "effort_none":
                self._apply_effort_none(extra_body, kwargs)
            # omit / unsupported：不发送任何思考字段。
            return extra_body, kwargs

        if self.thinking_request_format == "openrouter_reasoning":
            extra_body["reasoning"] = {
                "effort": (effort or "medium") if enabled else "none"
            }
        elif self.thinking_request_format == "together_reasoning":
            extra_body["reasoning"] = {"enabled": enabled}
        elif self.thinking_request_format in {
            "deepseek_thinking",
            "zai_thinking",
        }:
            extra_body["thinking"] = {"type": "enabled" if enabled else "disabled"}
            if enabled and self.thinking_request_format == "zai_thinking":
                extra_body["thinking"]["clear_thinking"] = False
            if effort:
                kwargs["reasoning_effort"] = effort
        elif self.thinking_request_format == "qwen_enable_thinking":
            extra_body["enable_thinking"] = enabled
        elif self.thinking_request_format == "sglang_chat_template":
            extra_body["chat_template_kwargs"] = {
                "enable_thinking": enabled,
                "preserve_thinking": True,
            }
        elif self.thinking_request_format == "openai_reasoning_effort":
            kwargs["reasoning_effort"] = (effort or "medium") if enabled else "none"

        return extra_body, kwargs

    def _apply_disable_switch(self, extra_body: dict[str, Any]) -> None:
        """Send the dialect's explicit "do not think" switch."""
        if self.thinking_request_format in {"deepseek_thinking", "zai_thinking"}:
            extra_body["thinking"] = {"type": "disabled"}
        elif self.thinking_request_format == "together_reasoning":
            extra_body["reasoning"] = {"enabled": False}
        elif self.thinking_request_format == "qwen_enable_thinking":
            extra_body["enable_thinking"] = False
        elif self.thinking_request_format == "sglang_chat_template":
            extra_body["chat_template_kwargs"] = {
                "enable_thinking": False,
                "preserve_thinking": True,
            }

    def _apply_effort_none(
        self,
        extra_body: dict[str, Any],
        kwargs: dict[str, Any],
    ) -> None:
        """Ask for the lowest effort. The service may still return reasoning."""
        if self.thinking_request_format == "openrouter_reasoning":
            extra_body["reasoning"] = {"effort": "none"}
        else:
            kwargs["reasoning_effort"] = "none"


_OPENAI_LEVELS: tuple[tuple[ReasoningLevel, str], ...] = (
    ("minimal", "minimal"),
    ("low", "low"),
    ("medium", "medium"),
    ("high", "high"),
)
_OPENROUTER_LEVELS: tuple[tuple[ReasoningLevel, str], ...] = (
    ("minimal", "minimal"),
    ("low", "low"),
    ("medium", "medium"),
    ("high", "high"),
    ("xhigh", "xhigh"),
    ("max", "max"),
)
# DeepSeek 官方思考模式只开放 high / max 两档。
_DEEPSEEK_LEVELS: tuple[tuple[ReasoningLevel, str], ...] = (
    ("high", "high"),
    ("max", "max"),
)
# Z.AI 把 low/medium/high 都落到 high，只有 max 是独立档。
_ZAI_LEVELS: tuple[tuple[ReasoningLevel, str], ...] = (
    ("low", "high"),
    ("medium", "high"),
    ("high", "high"),
    ("max", "max"),
)

DEFAULT_COMPAT = OpenAICompat()
OPENAI_COMPAT = OpenAICompat(family="openai")
OPENAI_REASONING_COMPAT = OpenAICompat(
    family="openai",
    thinking_request_format="openai_reasoning_effort",
    thinking_levels=_OPENAI_LEVELS,
)
OPENROUTER_COMPAT = OpenAICompat(
    family="openrouter",
    thinking_request_format="openrouter_reasoning",
    thinking_levels=_OPENROUTER_LEVELS,
    # 开启 thinking 后，多轮 tool 请求里历史 assistant 必须带回 reasoning_content。
    requires_reasoning_replay=True,
    replay_assistant_reasoning_content=True,
    replay_reasoning_details=True,
)
# 月之暗面官方 OpenAI-compatible（模型 id 多为 kimi-*，不是 OpenRouter 的 moonshotai/ 前缀）
MOONSHOT_OFFICIAL_COMPAT = OpenAICompat(
    family="moonshot-official",
    # Moonshot 官方接口当前没有通用的布尔切换参数；保留响应回放兼容性，
    # 需要代理层参数时由管理员显式选择对应格式。
    thinking_request_format="none",
    requires_reasoning_replay=True,
    replay_assistant_reasoning_content=True,
)
# DeepSeek 官方 API（api.deepseek.com）
DEEPSEEK_OFFICIAL_COMPAT = OpenAICompat(
    family="deepseek-official",
    thinking_request_format="deepseek_thinking",
    thinking_levels=_DEEPSEEK_LEVELS,
    requires_reasoning_replay=True,
    replay_assistant_reasoning_content=True,
    # 思考模式下发送 tool_choice 会被直接拒绝。
    supports_tool_choice=False,
    max_tokens_field="max_tokens",
)
TOGETHER_COMPAT = OpenAICompat(
    family="together",
    thinking_request_format="together_reasoning",
    requires_reasoning_replay=True,
)
ZAI_GLM_COMPAT = OpenAICompat(
    family="zai-glm",
    thinking_request_format="zai_thinking",
    thinking_levels=_ZAI_LEVELS,
    supports_developer_role=False,
    requires_reasoning_replay=True,
    replay_assistant_reasoning_content=True,
    max_tokens_field="max_tokens",
)
QWEN_THINKING_COMPAT = OpenAICompat(
    family="qwen-thinking",
    thinking_request_format="qwen_enable_thinking",
    max_tokens_field="max_tokens",
)
DASHSCOPE_KIMI_COMPAT = OpenAICompat(
    family="dashscope-kimi",
    thinking_request_format="qwen_enable_thinking",
    requires_reasoning_replay=True,
    replay_assistant_reasoning_content=True,
    max_tokens_field="max_tokens",
)
MINIMAX_M2_COMPAT = OpenAICompat(
    family="minimax-m2",
    thinking_request_format="openrouter_reasoning",
    requires_reasoning_replay=True,
    replay_assistant_reasoning_content=True,
)
KIMI_K25_COMPAT = OpenAICompat(
    family="kimi-k2.5",
    thinking_request_format="openrouter_reasoning",
    requires_reasoning_replay=True,
    replay_assistant_reasoning_content=True,
)
SGLANG_QWEN_COMPAT = OpenAICompat(
    family="sglang-qwen",
    thinking_request_format="sglang_chat_template",
    requires_reasoning_replay=True,
    replay_assistant_reasoning_content=True,
    max_tokens_field="max_tokens",
)

# 方言 id → 规则。id 与 family 相同，便于管理员在界面上直接选择。
DIALECTS: dict[str, OpenAICompat] = {
    "default": DEFAULT_COMPAT,
    "openai": OPENAI_COMPAT,
    "openai-reasoning": OPENAI_REASONING_COMPAT,
    "openrouter": OPENROUTER_COMPAT,
    "moonshot-official": MOONSHOT_OFFICIAL_COMPAT,
    "deepseek-official": DEEPSEEK_OFFICIAL_COMPAT,
    "together": TOGETHER_COMPAT,
    "zai-glm": ZAI_GLM_COMPAT,
    "qwen-thinking": QWEN_THINKING_COMPAT,
    "dashscope-kimi": DASHSCOPE_KIMI_COMPAT,
    "minimax-m2": MINIMAX_M2_COMPAT,
    "kimi-k2.5": KIMI_K25_COMPAT,
    "sglang-qwen": SGLANG_QWEN_COMPAT,
}

DIALECT_LABELS: dict[str, str] = {
    "default": "通用（保守默认）",
    "openai": "OpenAI",
    "openai-reasoning": "OpenAI 推理模型",
    "openrouter": "OpenRouter",
    "moonshot-official": "月之暗面官方",
    "deepseek-official": "DeepSeek 官方",
    "together": "Together",
    "zai-glm": "智谱 Z.AI",
    "qwen-thinking": "阿里云百炼 Qwen",
    "dashscope-kimi": "阿里云百炼 Kimi",
    "minimax-m2": "MiniMax",
    "kimi-k2.5": "Kimi K2.5",
    "sglang-qwen": "SGLang / vLLM",
}


@dataclass(frozen=True, slots=True)
class DialectRule:
    """One ordered suggestion rule. Base URL hints never bind the request path."""

    dialect: str
    backends: tuple[str, ...] = ()
    base_url_hints: tuple[str, ...] = ()
    model_prefixes: tuple[str, ...] = ()
    model_equals: tuple[str, ...] = ()
    model_excludes: tuple[str, ...] = ()
    strip_model_prefix: str = ""


# 顺序敏感：后端指纹 > Base URL > 仅凭模型名。仅凭模型名的规则相当于兜底，
# 因为中转站会把各家模型挂在同一个地址下。
DIALECT_RULES: tuple[DialectRule, ...] = (
    DialectRule(dialect="sglang-qwen", backends=("sglang", "vllm")),
    DialectRule(dialect="openrouter", base_url_hints=("openrouter.ai",)),
    DialectRule(
        dialect="openai-reasoning",
        base_url_hints=("api.openai.com",),
        model_prefixes=("gpt-5", "o1", "o3", "o4", "codex-mini"),
        model_excludes=("-chat-latest",),
        strip_model_prefix="openai/",
    ),
    DialectRule(dialect="openai", base_url_hints=("api.openai.com",)),
    DialectRule(
        dialect="together",
        base_url_hints=("api.together.xyz", "api.together.ai"),
    ),
    DialectRule(
        dialect="moonshot-official",
        base_url_hints=("api.moonshot.cn", "api.moonshot.com"),
    ),
    DialectRule(dialect="deepseek-official", base_url_hints=("api.deepseek.com",)),
    DialectRule(dialect="zai-glm", base_url_hints=("api.z.ai", "open.bigmodel.cn")),
    DialectRule(
        dialect="dashscope-kimi",
        base_url_hints=("dashscope.aliyuncs.com",),
        model_prefixes=("kimi/",),
    ),
    DialectRule(dialect="qwen-thinking", base_url_hints=("dashscope.aliyuncs.com",)),
    DialectRule(dialect="zai-glm", model_prefixes=("z-ai/glm-",)),
    DialectRule(dialect="qwen-thinking", model_prefixes=("qwen/",)),
    DialectRule(dialect="kimi-k2.5", model_equals=("moonshotai/kimi-k2.5",)),
    DialectRule(dialect="minimax-m2", model_prefixes=("minimax/",)),
    # llm-gateway 把 DeepSeek 挂成 ds/…，地址对不上 api.deepseek.com；不认出来就走通用
    # openai 方言，回放历史时不带 reasoning_content，思考模式的工具续轮直接 400。
    DialectRule(dialect="deepseek-official", model_prefixes=("ds/",)),
)


@dataclass(frozen=True, slots=True)
class DialectMatch:
    """Why a dialect was chosen — surfaced to administrators and debug logs."""

    dialect: str
    matched_by: Literal["explicit", "backend", "base_url", "model", "fallback"]
    evidence: str = ""

    @property
    def spec(self) -> OpenAICompat:
        return DIALECTS.get(self.dialect, DEFAULT_COMPAT)


def suggest_dialect(
    model: str = "",
    api_base: str = "",
    backend: str = "",
) -> DialectMatch:
    """Guess a dialect from the service fingerprint.

    Used when an administrator registers a service or model, and as the startup
    default. It is a hint, never the final answer: an offline gateway can serve
    any model family behind an arbitrary URL.
    """
    model_lower = model.strip().lower()
    api_base_lower = api_base.strip().lower()
    backend_lower = backend.strip().lower()

    for rule in DIALECT_RULES:
        if rule.backends:
            if backend_lower and backend_lower in rule.backends:
                return DialectMatch(rule.dialect, "backend", backend_lower)
            continue

        matched_base = ""
        if rule.base_url_hints:
            matched_base = next(
                (hint for hint in rule.base_url_hints if hint in api_base_lower),
                "",
            )
            if not matched_base:
                continue

        candidate = model_lower
        if rule.strip_model_prefix:
            candidate = candidate.removeprefix(rule.strip_model_prefix)
        if rule.model_excludes and any(
            item in candidate for item in rule.model_excludes
        ):
            continue
        if rule.model_prefixes and not candidate.startswith(rule.model_prefixes):
            continue
        if rule.model_equals and candidate not in rule.model_equals:
            continue

        if matched_base:
            return DialectMatch(rule.dialect, "base_url", matched_base)
        return DialectMatch(rule.dialect, "model", model_lower)

    return DialectMatch("default", "fallback", "")


_EXPLICIT_THINKING_COMPATS: dict[ThinkingRequestFormat, OpenAICompat] = {
    "none": DEFAULT_COMPAT,
    "openai_reasoning_effort": OPENAI_REASONING_COMPAT,
    "openrouter_reasoning": OPENROUTER_COMPAT,
    "deepseek_thinking": DEEPSEEK_OFFICIAL_COMPAT,
    "together_reasoning": TOGETHER_COMPAT,
    "zai_thinking": ZAI_GLM_COMPAT,
    "qwen_enable_thinking": QWEN_THINKING_COMPAT,
    "sglang_chat_template": SGLANG_QWEN_COMPAT,
}


@dataclass(frozen=True, slots=True)
class DialectResolution:
    """The dialect actually used for one request, plus how we got there."""

    compat: OpenAICompat
    match: DialectMatch
    overrides: tuple[str, ...] = field(default=())

    def as_trace(self) -> dict[str, Any]:
        return {
            "dialect": self.match.dialect,
            "matched_by": self.match.matched_by,
            "evidence": self.match.evidence,
            "overrides": list(self.overrides),
            "thinking_request_format": self.compat.thinking_request_format,
            "thinking_off_mode": self.compat.off_mode,
            "thinking_off_supported": self.compat.off_supported,
            "max_tokens_field": self.compat.max_tokens_field,
            "supports_tool_choice": self.compat.supports_tool_choice,
            "requires_reasoning_replay": self.compat.requires_reasoning_replay,
            "replay_assistant_reasoning_content": (
                self.compat.replay_assistant_reasoning_content
            ),
            "replay_reasoning_details": self.compat.replay_reasoning_details,
            "supports_image_input": self.compat.supports_image_input,
        }


def resolve_dialect(
    model: str,
    api_base: str = "",
    backend: str = "",
    *,
    dialect: str = "auto",
    thinking_request_format: ThinkingRequestFormatSetting = "auto",
    supports_vision_override: bool | None = None,
    tool_result_image_mode: str = "user_message",
    thinking_off_mode: ThinkingOffMode | str | None = None,
) -> DialectResolution:
    """Resolve one request's dialect, recording why it was chosen."""
    overrides: list[str] = []
    selected = (dialect or "auto").strip()
    if selected and selected != "auto" and selected in DIALECTS:
        match = DialectMatch(selected, "explicit", "administrator")
    else:
        match = suggest_dialect(model, api_base, backend)
    compat = match.spec

    # 已识别供应商时只覆盖请求字段；未知代理服务则采用所选供应商的完整回放规则。
    if thinking_request_format != "auto":
        overrides.append(f"thinking_request_format={thinking_request_format}")
        compat = (
            _EXPLICIT_THINKING_COMPATS[thinking_request_format]
            if compat is DEFAULT_COMPAT
            else replace(compat, thinking_request_format=thinking_request_format)
        )

    # 模型级关闭方式（探测结论或管理员配置）优先于方言推导。放在
    # thinking_request_format 之后，因为关闭方式看的是最终生效的格式。
    if thinking_off_mode in ("disable", "effort_none", "omit", "unsupported"):
        compat = replace(compat, thinking_off_mode=thinking_off_mode)  # type: ignore[arg-type]
        overrides.append(f"thinking_off_mode={thinking_off_mode}")

    supports_image = (
        supports_vision_override if supports_vision_override is not None else True
    )
    compat = replace(
        compat,
        supports_image_input=supports_image,
        allow_data_url=supports_image,
        tool_result_image_mode=tool_result_image_mode,
    )
    return DialectResolution(compat=compat, match=match, overrides=tuple(overrides))


def resolve_compat(
    model: str,
    api_base: str = "",
    backend: str = "",
    *,
    dialect: str = "auto",
    thinking_request_format: ThinkingRequestFormatSetting = "auto",
    supports_vision_override: bool | None = None,
    tool_result_image_mode: str = "user_message",
    thinking_off_mode: ThinkingOffMode | str | None = None,
) -> OpenAICompat:
    return resolve_dialect(
        model,
        api_base,
        backend,
        dialect=dialect,
        thinking_request_format=thinking_request_format,
        supports_vision_override=supports_vision_override,
        tool_result_image_mode=tool_result_image_mode,
        thinking_off_mode=thinking_off_mode,
    ).compat

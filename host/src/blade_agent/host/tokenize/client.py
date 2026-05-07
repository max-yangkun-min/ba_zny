from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence

from jinja2.sandbox import ImmutableSandboxedEnvironment
from markupsafe import Markup
from tokenizers import Tokenizer


@dataclass(slots=True)
class TokenizerClientConfig:
    """Config for local tokenizer counting."""

    model: str = "qwen3.5"
    add_generation_prompt: bool = True
    enable_thinking: bool | None = None


class TokenizerClient:
    """Local tokenizer client based on `tokenizers` + local chat templates."""

    _DEFAULT_MODEL_DIR = "qwen3.5"
    _SUPPORTED_MODEL_DIRS = {
        "glm4.5": "glm4.5",
        "glm5": "glm5",
        "minimax-m2": "minimax-m2",
        "qwen3.5": "qwen3.5",
    }

    def __init__(self, config: TokenizerClientConfig | None = None) -> None:
        self.config = config or TokenizerClientConfig()
        self.model_dir = self._resolve_model_dir(self.config.model)

        base_dir = Path(__file__).resolve().parent / "data" / self.model_dir
        self._tokenizer = Tokenizer.from_file(str(base_dir / "tokenizer.json"))
        self._template = self._load_chat_template(base_dir)
        # 使用 ImmutableSandboxedEnvironment 并设置 trim_blocks/lstrip_blocks=True，
        # 与 HuggingFace transformers 的 apply_chat_template 行为对齐，
        # 确保 Jinja block 标签周围的空白处理一致，避免 tools 渲染产生细微差异。
        self._jinja_env = ImmutableSandboxedEnvironment(trim_blocks=True, lstrip_blocks=True)
        # 保持 tojson 输出中的 unicode 字符，避免 \\u2222 等转义序列膨胀 token 数。
        # sort_keys=False 保持原始插入顺序，与 HuggingFace transformers 一致。
        json_policy = dict(self._jinja_env.policies.get("json.dumps_kwargs", {}))
        json_policy["ensure_ascii"] = False
        json_policy["sort_keys"] = False
        self._jinja_env.policies["json.dumps_kwargs"] = json_policy
        # 注册自定义 tojson filter，绕过 Jinja2 默认的 htmlsafe_json_dumps
        # （默认会将 ' → \u0027、< → \u003c 等 HTML 转义），与远端 HuggingFace
        # transformers 的 apply_chat_template 行为保持一致。
        self._jinja_env.filters["tojson"] = self._tojson_filter

    @staticmethod
    def _tojson_filter(value: Any, indent: int | None = None) -> Markup:
        """tojson filter that uses plain json.dumps (no HTML-safe escaping).

        HuggingFace transformers 的 apply_chat_template 内部直接用
        json.dumps，不经过 Jinja2 的 htmlsafe_json_dumps。默认的
        htmlsafe_json_dumps 会将 ' → \\u0027 等，导致 token 计数偏差。
        """
        return Markup(json.dumps(value, ensure_ascii=False, sort_keys=False, indent=indent))

    @classmethod
    def _resolve_model_dir(cls, model: str | None) -> str:
        if not model:
            return cls._DEFAULT_MODEL_DIR

        lowered = model.lower()
        if lowered in cls._SUPPORTED_MODEL_DIRS:
            return cls._SUPPORTED_MODEL_DIRS[lowered]

        for key, value in cls._SUPPORTED_MODEL_DIRS.items():
            if key in lowered:
                return value

        return cls._DEFAULT_MODEL_DIR

    @staticmethod
    def _load_chat_template(model_data_dir: Path) -> str:
        jinja_template_path = model_data_dir / "chat_template.jinja"

        if jinja_template_path.exists():
            return jinja_template_path.read_text(encoding="utf-8")

        raise FileNotFoundError(f"chat_template.jinja not found in {model_data_dir}")

    def build_prompt_from_messages(
        self,
        messages: Sequence[Mapping[str, Any]],
        *,
        tools: Sequence[Mapping[str, Any]] | None = None,
        add_generation_prompt: bool | None = None,
        enable_thinking: bool | None = None,
        extra_context: Mapping[str, Any] | None = None,
    ) -> str:
        """Render prompt using model chat template and message list."""

        if not messages:
            raise ValueError("messages must not be empty")

        ctx: dict[str, Any] = {
            "messages": list(messages),
            "tools": list(tools) if tools else None,
            "add_generation_prompt": (
                self.config.add_generation_prompt if add_generation_prompt is None else add_generation_prompt
            ),
        }

        if enable_thinking is None:
            if self.config.enable_thinking is not None:
                ctx["enable_thinking"] = self.config.enable_thinking
        else:
            ctx["enable_thinking"] = enable_thinking

        if extra_context:
            ctx.update(dict(extra_context))

        def _raise_exception(msg: str) -> str:
            raise ValueError(f"chat template render error: {msg}")

        template = self._jinja_env.from_string(self._template)
        return template.render(
            **ctx,
            raise_exception=_raise_exception,
        )

    def count_tokens_from_prompt(self, prompt: str) -> int:
        """Count token number for a rendered prompt string."""

        if not isinstance(prompt, str):
            raise TypeError("prompt must be a string")

        return len(self._tokenizer.encode(prompt).ids)

    def count_tokens_from_messages(
        self,
        messages: Sequence[Mapping[str, Any]],
        *,
        tools: Sequence[Mapping[str, Any]] | None = None,
        add_generation_prompt: bool | None = None,
        enable_thinking: bool | None = None,
        extra_context: Mapping[str, Any] | None = None,
    ) -> int:
        """Build prompt from messages and then count token number."""
        prompt = self.build_prompt_from_messages(
            messages,
            tools=tools,
            add_generation_prompt=add_generation_prompt,
            enable_thinking=enable_thinking,
            extra_context=extra_context,
        )
        return self.count_tokens_from_prompt(prompt)

    def count_tokens_from_messages_detail(
        self,
        messages: Sequence[Mapping[str, Any]],
        *,
        tools: Sequence[Mapping[str, Any]] | None = None,
        add_generation_prompt: bool | None = None,
        enable_thinking: bool | None = None,
        extra_context: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Build prompt from messages and return detailed token breakdown.

        Returns a dict with "prompt" (the rendered prompt string) and
        "prompt_tokens" containing total, system_tokens, user_tokens,
        and tools_tokens.
        """
        common_kwargs: dict[str, Any] = {
            "add_generation_prompt": add_generation_prompt,
            "enable_thinking": enable_thinking,
            "extra_context": extra_context,
        }

        # total: full count with all messages + tools
        total = self.count_tokens_from_messages(messages, tools=tools, **common_kwargs)

        # Split messages by role
        non_system_messages = [m for m in messages if m.get("role") != "system"]

        # user_tokens: non-system messages, no tools
        user_tokens = self.count_tokens_from_messages(non_system_messages, tools=None, **common_kwargs)

        # system_tokens: differential between all messages and non-system messages (no tools)
        system_tokens = self.estimate_system_tokens(messages, **common_kwargs)

        # tools_tokens: use dummy messages to isolate the tools overhead
        tools_tokens = self.estimate_tools_tokens(tools=tools, **common_kwargs)

        prompt = self.build_prompt_from_messages(
            messages,
            tools=tools,
            add_generation_prompt=add_generation_prompt,
            enable_thinking=enable_thinking,
            extra_context=extra_context,
        )

        return {
            "prompt": prompt,
            "prompt_tokens": {
                "total": total,
                "system_tokens": system_tokens,
                "user_tokens": user_tokens,
                "tools_tokens": tools_tokens,
            },
        }


    def estimate_system_tokens(
        self,
        messages: Sequence[Mapping[str, Any]],
        *,
        add_generation_prompt: bool | None = None,
        enable_thinking: bool | None = None,
        extra_context: Mapping[str, Any] | None = None,
    ) -> int:
        """Estimate the token overhead introduced by system messages.

        Computes the difference between counting all messages (no tools)
        and counting only non-system messages (no tools).
        """
        common_kwargs: dict[str, Any] = {
            "add_generation_prompt": add_generation_prompt,
            "enable_thinking": enable_thinking,
            "extra_context": extra_context,
        }
        non_system_messages = [m for m in messages if m.get("role") != "system"]
        full_no_tools = self.count_tokens_from_messages(messages, tools=None, **common_kwargs)
        without_system = self.count_tokens_from_messages(non_system_messages, tools=None, **common_kwargs)
        return max(0, full_no_tools - without_system)

    def estimate_tools_tokens(
        self,
        *,
        tools: Sequence[Mapping[str, Any]] | None = None,
        add_generation_prompt: bool | None = None,
        enable_thinking: bool | None = None,
        extra_context: Mapping[str, Any] | None = None,
    ) -> int:
        """Estimate the token overhead introduced by tools schema.

        Uses dummy system + user messages to isolate the tools contribution
        via differential counting.
        """
        if not tools:
            return 0
        common_kwargs: dict[str, Any] = {
            "add_generation_prompt": add_generation_prompt,
            "enable_thinking": enable_thinking,
            "extra_context": extra_context,
        }
        dummy_messages: list[dict[str, Any]] = [
            {"role": "system", "content": "s"},
            {"role": "user", "content": "u"},
        ]
        with_tools = self.count_tokens_from_messages(dummy_messages, tools=tools, **common_kwargs)
        without_tools = self.count_tokens_from_messages(dummy_messages, tools=None, **common_kwargs)
        return max(0, with_tools - without_tools)


__all__ = ["TokenizerClient", "TokenizerClientConfig"]

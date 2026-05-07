from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence

from jinja2 import Environment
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
        self._jinja_env = Environment(autoescape=False, trim_blocks=False, lstrip_blocks=False)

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
                self.config.add_generation_prompt
                if add_generation_prompt is None
                else add_generation_prompt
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


__all__ = ["TokenizerClient", "TokenizerClientConfig"]

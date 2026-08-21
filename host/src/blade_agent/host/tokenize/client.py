from __future__ import annotations

import json
import hashlib
import secrets
from dataclasses import dataclass
from pathlib import Path
from types import ModuleType
from typing import Any, Mapping, Sequence
from http.client import HTTPException
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from jinja2.sandbox import ImmutableSandboxedEnvironment
from markupsafe import Markup
from tokenizers import Tokenizer


@dataclass(slots=True)
class TokenizerClientConfig:
    """Config for local tokenizer counting."""

    model: str = "qwen3.5"
    add_generation_prompt: bool = True
    enable_thinking: bool | None = None
    # Normal reads are strictly local.  Only explicit engine/Docker warmup may
    # opt into downloading missing assets.
    download_missing: bool = False


class TokenizerClient:
    """Local tokenizer client based on `tokenizers` + local chat templates."""

    _DEFAULT_MODEL_DIR = "qwen3.5"
    _SUPPORTED_MODEL_DIRS = {
        "deepseek-v4": "deepseek-v4",
        "glm4.5": "glm4.5",
        "glm5": "glm5",
        "minimax-m2": "minimax-m2",
        "qwen3.5": "qwen3.5",
    }
    _MODEL_ID_RULES: tuple[tuple[str, str], ...] = (
        # DeepSeek V4 系列使用官方 encoding/encoding_dsv4.py
        ("deepseek-v4", "deepseek-v4"),
        ("deepseekv4", "deepseek-v4"),
        ("deepseek/deepseek-v4", "deepseek-v4"),
        # Qwen 3.5/3.6 系列共用 qwen3.5 tokenizer
        ("qwen3.6", "qwen3.5"),
        ("qwen3.5", "qwen3.5"),
        # GLM 5.x 与 4.7-Flash 归到 glm5
        ("glm-5", "glm5"),
        ("glm5", "glm5"),
        ("glm-4.7-flash", "glm5"),
        # GLM 4.5/4.6/4.7/4.5v/4.6v 归到 glm4.5
        ("glm-4.7", "glm4.5"),
        ("glm-4.6", "glm4.5"),
        ("glm-4.5", "glm4.5"),
        ("glm4.5", "glm4.5"),
        # MiniMax M2 系列
        ("minimax-m2", "minimax-m2"),
        ("minimax m2", "minimax-m2"),
    )
    _FALLBACK_TOKENIZER_URLS: dict[str, list[str]] = {
        "deepseek-v4": [
            "https://www.modelscope.cn/models/deepseek-ai/DeepSeek-V4-Pro/resolve/master/tokenizer.json",
            "https://huggingface.co/deepseek-ai/DeepSeek-V4-Pro/resolve/main/tokenizer.json",
        ],
        "glm4.5": [
            "https://www.modelscope.cn/models/ZhipuAI/GLM-4.7/resolve/master/tokenizer.json",
            "https://huggingface.co/zai-org/GLM-4.7/resolve/main/tokenizer.json",
        ],
        "glm5": [
            "https://www.modelscope.cn/models/ZhipuAI/GLM-5/resolve/master/tokenizer.json",
            "https://huggingface.co/zai-org/GLM-5/resolve/main/tokenizer.json",
        ],
        "minimax-m2": [
            "https://www.modelscope.cn/models/miniMax/MiniMax-M2/resolve/master/tokenizer.json",
            "https://huggingface.co/MiniMaxAI/MiniMax-M2/resolve/main/tokenizer.json",
        ],
        "qwen3.5": [
            "https://www.modelscope.cn/models/Qwen/Qwen3.5-122B-A10B/resolve/master/tokenizer.json",
            "https://huggingface.co/Qwen/Qwen3.5-122B-A10B/resolve/main/tokenizer.json",
        ],
    }
    _EXPECTED_TOKENIZER_SHA256 = {
        "deepseek-v4": "8f9f37ca37fdc4f5fd36d5cf4d3b0e8392edb4e894fd10cc0d70b4957c8633cf",
        "glm4.5": "9340665016419c825c4bdabbcc9acc43b7ca2c68ce142724afa829abb1be5efd",
        "glm5": "19e773648cb4e65de8660ea6365e10acca112d42a854923df93db4a6f333a82d",
        "minimax-m2": "757622126525aeeb131756849d93298070ff3f0319c455ec8c5bb0f6b1cebbe8",
        "qwen3.5": "5f9e4d4901a92b997e463c1f46055088b6cca5ca61a6522d1b9f64c4bb81cb42",
    }

    def __init__(self, config: TokenizerClientConfig | None = None) -> None:
        self.config = config or TokenizerClientConfig()
        # model 来源链路：
        # .env 的 MODEL_ID -> EngineConfig.model (host/llm/config.py)
        # -> Engine._build_tokenizer_client() 传入 TokenizerClientConfig.model
        # -> 这里做 tokenizer 目录匹配（支持按 MODEL_ID 关键词映射）。
        self.model_dir = self._resolve_model_dir(self.config.model)

        base_dir = Path(__file__).resolve().parent / "data" / self.model_dir
        tokenizer_path = self._ensure_tokenizer_json(base_dir)
        self._tokenizer = Tokenizer.from_file(str(tokenizer_path))
        self._dsv4_encoding = self._load_dsv4_encoding(base_dir)
        self._template = "" if self._dsv4_encoding is not None else self._load_chat_template(base_dir)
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
    def _tojson_filter(
        value: Any,
        indent: int | None = None,
        **kwargs: Any,
    ) -> Markup:
        """tojson filter that uses plain json.dumps (no HTML-safe escaping).

        HuggingFace transformers 的 apply_chat_template 内部直接用
        json.dumps，不经过 Jinja2 的 htmlsafe_json_dumps。默认的
        htmlsafe_json_dumps 会将 ' → \\u0027 等，导致 token 计数偏差。
        """
        dumps_kwargs = {"ensure_ascii": False, "sort_keys": False, **kwargs}
        return Markup(json.dumps(value, indent=indent, **dumps_kwargs))

    @classmethod
    def _resolve_model_dir(cls, model: str | None) -> str:
        if not model:
            return cls._DEFAULT_MODEL_DIR

        lowered = model.lower()
        if lowered in cls._SUPPORTED_MODEL_DIRS:
            return cls._SUPPORTED_MODEL_DIRS[lowered]

        for pattern, value in cls._MODEL_ID_RULES:
            if pattern in lowered:
                return value

        for key, value in cls._SUPPORTED_MODEL_DIRS.items():
            if key in lowered:
                return value

        return cls._DEFAULT_MODEL_DIR

    @classmethod
    def supports_model(cls, model: str | None) -> bool:
        if not model:
            return False

        lowered = model.lower()
        if lowered in cls._SUPPORTED_MODEL_DIRS:
            return True

        if any(pattern in lowered for pattern, _value in cls._MODEL_ID_RULES):
            return True

        return any(key in lowered for key in cls._SUPPORTED_MODEL_DIRS)

    @staticmethod
    def _load_chat_template(model_data_dir: Path) -> str:
        jinja_template_path = model_data_dir / "chat_template.jinja"

        if jinja_template_path.exists():
            return jinja_template_path.read_text(encoding="utf-8")

        raise FileNotFoundError(f"chat_template.jinja not found in {model_data_dir}")

    @staticmethod
    def _load_dsv4_encoding(model_data_dir: Path) -> ModuleType | None:
        encoding_path = model_data_dir / "encoding" / "encoding_dsv4.py"
        if not encoding_path.exists():
            return None
        module = ModuleType("blade_agent_deepseek_v4_encoding")
        module.__file__ = str(encoding_path)
        source = encoding_path.read_text(encoding="utf-8")
        exec(compile(source, str(encoding_path), "exec"), module.__dict__)
        return module

    def _ensure_tokenizer_json(self, model_data_dir: Path) -> Path:
        bundled_path = model_data_dir / "tokenizer.json"
        expected_sha256 = self._EXPECTED_TOKENIZER_SHA256.get(self.model_dir)
        if bundled_path.exists():
            self._validate_tokenizer_file(bundled_path, expected_sha256)
            return bundled_path

        tokenizer_path = self._tokenizer_cache_root() / self.model_dir / "tokenizer.json"
        if tokenizer_path.exists():
            self._validate_tokenizer_file(tokenizer_path, expected_sha256)
            return tokenizer_path

        download_missing = getattr(getattr(self, "config", None), "download_missing", False)
        if not download_missing:
            raise FileNotFoundError(
                f"tokenizer.json not found in {model_data_dir} or {tokenizer_path.parent}"
            )

        tokenizer_path.parent.mkdir(parents=True, exist_ok=True)
        download_errors: list[str] = []
        for url in self._candidate_tokenizer_urls():
            try:
                self._download_tokenizer_json(url, tokenizer_path, expected_sha256=expected_sha256)
                return tokenizer_path
            except (HTTPError, URLError, OSError, TimeoutError, ValueError, HTTPException) as exc:
                download_errors.append(f"{url}: {exc}")

        detail = "; ".join(download_errors) if download_errors else "no candidate URL"
        raise FileNotFoundError(
            f"tokenizer.json not found in {model_data_dir} or {tokenizer_path.parent}, "
            f"and auto-download failed: {detail}"
        )

    @staticmethod
    def _tokenizer_cache_root() -> Path:
        return Path.home() / ".cache" / "blade-agent" / "tokenizers"

    @staticmethod
    def _validate_tokenizer_file(
        tokenizer_path: Path,
        expected_sha256: str | None,
    ) -> None:
        if not expected_sha256:
            return
        actual_sha256 = TokenizerClient._sha256_hex(tokenizer_path.read_bytes())
        if actual_sha256 != expected_sha256:
            raise ValueError(
                f"tokenizer.json sha256 mismatch at {tokenizer_path}: "
                f"expected {expected_sha256}, got {actual_sha256}"
            )

    def _candidate_tokenizer_urls(self) -> list[str]:
        return self._FALLBACK_TOKENIZER_URLS.get(self.model_dir, [])

    @staticmethod
    def _download_tokenizer_json(
        url: str,
        target_path: Path,
        *,
        expected_sha256: str | None = None,
    ) -> None:
        req = Request(url, headers={"User-Agent": "blade-agent-tokenizer-bootstrap/1.0"})
        with urlopen(req, timeout=20) as response:
            if response.status != 200:
                raise ValueError(f"unexpected http status: {response.status}")
            content = response.read()
            if not content:
                raise ValueError("empty response body")
        actual_sha256 = TokenizerClient._sha256_hex(content)
        if expected_sha256 and actual_sha256 != expected_sha256:
            raise ValueError(f"sha256 mismatch: expected {expected_sha256}, got {actual_sha256}")
        target_path.parent.mkdir(parents=True, exist_ok=True)
        temporary_path = target_path.with_name(
            f".{target_path.name}.tmp-{secrets.token_hex(8)}"
        )
        try:
            temporary_path.write_bytes(content)
            temporary_path.replace(target_path)
        except BaseException:
            temporary_path.unlink(missing_ok=True)
            raise

    @staticmethod
    def _sha256_hex(content: bytes) -> str:
        return hashlib.sha256(content).hexdigest()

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

        if self._dsv4_encoding is not None:
            return self._build_dsv4_prompt_from_messages(
                messages,
                tools=tools,
                add_generation_prompt=add_generation_prompt,
                enable_thinking=enable_thinking,
            )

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

    def _build_dsv4_prompt_from_messages(
        self,
        messages: Sequence[Mapping[str, Any]],
        *,
        tools: Sequence[Mapping[str, Any]] | None = None,
        add_generation_prompt: bool | None = None,
        enable_thinking: bool | None = None,
    ) -> str:
        if self._dsv4_encoding is None:
            raise RuntimeError("DSV4 encoding is not loaded")

        encoded_messages = [dict(message) for message in messages]
        if tools:
            if encoded_messages and encoded_messages[0].get("role") == "system":
                encoded_messages[0] = {**encoded_messages[0], "tools": list(tools)}
            else:
                encoded_messages.insert(0, {"role": "system", "content": "", "tools": list(tools)})

        resolved_enable_thinking = (
            self.config.enable_thinking if enable_thinking is None else enable_thinking
        )
        thinking_mode = "chat" if resolved_enable_thinking is False else "thinking"
        resolved_add_generation_prompt = (
            self.config.add_generation_prompt if add_generation_prompt is None else add_generation_prompt
        )
        return str(
            self._dsv4_encoding.encode_messages(
                encoded_messages,
                thinking_mode=thinking_mode,
                add_generation_prompt=resolved_add_generation_prompt,
            )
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

"""Engine configuration and LLM profile factory."""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass, field
from pathlib import Path

import httpx
from dotenv import load_dotenv
from pydantic import AliasChoices, Field
from pydantic_settings import BaseSettings

logger = logging.getLogger(__name__)

# Load .env by traversing upward from this file until we find one.
# Uses .git as the project root boundary to avoid loading unrelated .env files
# (.git is used instead of pyproject.toml because UV workspace members also have pyproject.toml).


def _find_env_file() -> Path | None:
    current = Path(__file__).resolve().parent
    while current != current.parent:
        candidate = current / ".env"
        if candidate.is_file():
            return candidate
        # Stop after checking the git root directory
        if (current / ".git").exists():
            return None
        current = current.parent
    return None


_env_path = _find_env_file()
if _env_path:
    load_dotenv(_env_path)


def get_ssl_verify() -> bool:
    """Return whether SSL certificates should be verified."""
    val = os.environ.get("SSL_VERIFY", "false").strip().lower()
    return val in ("true", "1", "yes", "on")


def detect_backend(base_url: str, api_key: str = "") -> str:
    """Probe /v1/models to detect backend type (sglang, vllm, or empty).

    Makes a single sync HTTP request at startup. Returns "" on failure.
    """
    if not base_url or "openrouter.ai" in base_url.lower():
        return ""
    url = f"{base_url.rstrip('/')}/models"
    headers: dict[str, str] = {}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    try:
        resp = httpx.get(url, timeout=5, verify=False, headers=headers)
        data = resp.json()
        owned_by = (data.get("data") or [{}])[0].get("owned_by", "")
        if "sglang" in owned_by.lower():
            return "sglang"
        if "vllm" in owned_by.lower():
            return "vllm"
    except Exception as exc:
        logger.debug("Backend detection failed for %s: %s", base_url, exc)
    return ""


@dataclass
class LLMProfile:
    """Encapsulates all parameters needed to call an OpenAI-compatible model.

    Configuration pattern: BASE_URL + MODEL_ID + API_KEY.
    - model: passed to the backend as-is
    - api_base: OpenAI-compatible base URL
    """

    model: str
    api_base: str = ""
    api_key: str = ""
    extra_headers: dict[str, str] = field(default_factory=dict)
    drop_params: bool = False
    provider_order: list[str] = field(default_factory=list)
    enable_thinking: bool = True
    backend: str = ""


class EngineConfig(BaseSettings):
    """Configuration for the core engine.

    Env vars: API_KEY, BASE_URL, MODEL_ID, HELICONE_API_KEY, DROP_PARAMS.
    """

    model: str = Field(default="", validation_alias=AliasChoices("MODEL_ID", "model"))
    api_key: str = Field(default="", validation_alias=AliasChoices("API_KEY", "api_key"))
    base_url: str = Field(
        default="", validation_alias=AliasChoices("BASE_URL", "base_url")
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
        default=100,
        validation_alias=AliasChoices("MAX_TURNS", "max_turns"),
    )
    enable_thinking: bool = Field(
        default=True,
        validation_alias=AliasChoices("ENABLE_THINKING", "enable_thinking"),
    )
    llm_backend: str = Field(
        default="",
        validation_alias=AliasChoices("LLM_BACKEND", "llm_backend"),
    )
    fast_model: str = Field(default="", validation_alias=AliasChoices("FAST_MODEL", "fast_model"))
    fast_base_url: str = Field(default="", validation_alias=AliasChoices("FAST_BASE_URL", "fast_base_url"))
    fast_api_key: str = Field(default="", validation_alias=AliasChoices("FAST_API_KEY", "fast_api_key"))
    sandbox_enabled: bool = Field(
        default=False,
        validation_alias=AliasChoices("SANDBOX_ENABLED", "sandbox_enabled"),
    )
    sandbox_image_prefix: str = Field(
        default="blade-sandbox",
        validation_alias=AliasChoices("SANDBOX_IMAGE_PREFIX", "sandbox_image_prefix"),
    )
    enable_memory: bool = Field(
        default=False,
        validation_alias=AliasChoices("ENABLE_MEMORY", "enable_memory"),
    )

    def create_profile(self) -> LLMProfile:
        """Create an LLMProfile from this config."""
        headers: dict[str, str] = {}
        if self.helicone_api_key:
            headers["Helicone-Auth"] = f"Bearer {self.helicone_api_key}"
        provider_list = (
            [p.strip() for p in self.provider_order.split(",") if p.strip()]
            if self.provider_order
            else []
        )
        backend = self.llm_backend or detect_backend(self.base_url, self.api_key)
        if backend:
            logger.info("LLM backend detected: %s", backend)
        return LLMProfile(
            model=self.model,
            api_base=self.base_url,
            api_key=self.api_key,
            extra_headers=headers,
            drop_params=self.drop_params,
            provider_order=provider_list,
            enable_thinking=self.enable_thinking,
            backend=backend,
        )

    def fast_profile(self) -> LLMProfile:
        """Return a lightweight LLM profile for plan progress updates."""
        if not self.fast_model:
            return self.create_profile()

        base_profile = self.create_profile()
        fast_base = self.fast_base_url or self.base_url
        # Reset backend when FAST endpoint differs from base — let auto-detect handle it
        backend = base_profile.backend if fast_base == self.base_url else ""
        return LLMProfile(
            model=self.fast_model,
            api_base=fast_base,
            api_key=self.fast_api_key or self.api_key,
            extra_headers=base_profile.extra_headers,
            drop_params=base_profile.drop_params,
            provider_order=base_profile.provider_order,
            enable_thinking=False,
            backend=backend,
        )

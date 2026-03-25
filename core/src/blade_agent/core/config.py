"""Engine configuration and LLM profile factory."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

from dotenv import load_dotenv
from pydantic import AliasChoices, Field
from pydantic_settings import BaseSettings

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
        return LLMProfile(
            model=self.model,
            api_base=self.base_url,
            api_key=self.api_key,
            extra_headers=headers,
            drop_params=self.drop_params,
            provider_order=provider_list,
        )

"""Engine configuration and OpenAI client factory."""

from __future__ import annotations

from pathlib import Path

from dotenv import load_dotenv
from openai import AsyncOpenAI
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


class EngineConfig(BaseSettings):
    """Configuration for the core engine.

    Env vars: API_KEY, BASE_URL, MODEL_ID, HELICONE_API_KEY.
    """

    model: str = Field(default="", validation_alias=AliasChoices("MODEL_ID", "model"))
    api_key: str = Field(validation_alias=AliasChoices("API_KEY", "api_key"))
    base_url: str = Field(validation_alias=AliasChoices("BASE_URL", "base_url"))
    helicone_api_key: str = Field(
        default="",
        validation_alias=AliasChoices("HELICONE_API_KEY", "helicone_api_key"),
    )

    def create_client(self) -> AsyncOpenAI:
        """Create a new AsyncOpenAI client from this config."""
        headers: dict[str, str] = {}
        if self.helicone_api_key:
            headers["Helicone-Auth"] = f"Bearer {self.helicone_api_key}"
        return AsyncOpenAI(
            base_url=self.base_url,
            api_key=self.api_key,
            default_headers=headers if headers else None,
        )

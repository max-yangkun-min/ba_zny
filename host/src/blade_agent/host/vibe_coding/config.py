"""Vibe coding configuration (reads from environment / .env)."""

from __future__ import annotations

from pydantic import AliasChoices, Field
from pydantic_settings import BaseSettings


class VibeCodingSettings(BaseSettings):
    templates_dir: str = Field(
        default="",
        validation_alias=AliasChoices("VIBE_CODING_TEMPLATES_DIR"),
    )
    volume_prefix: str = Field(
        default=".",
        validation_alias=AliasChoices("VIBE_CODING_VOLUME_PREFIX"),
    )
    sandbox_image: str = Field(
        default="registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:default-17",
        validation_alias=AliasChoices("VIBE_CODING_SANDBOX_IMAGE", "SANDBOX_IMAGE"),
    )

from __future__ import annotations

import json
import os
from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


def _default_upstreams() -> str:
    return json.dumps(
        {f"agent-{index}": f"http://127.0.0.1:{port}" for index, port in enumerate(range(18080, 18088))},
        separators=(",", ":"),
    )


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        env_prefix="BLADE_AGENT_GATEWAY_",
        extra="ignore",
    )

    db_path: Path = Field(default=Path("data/gateway.db"), alias="BLADE_AGENT_GATEWAY_DB")
    upstreams_raw: str = Field(default_factory=_default_upstreams, alias="BLADE_AGENT_UPSTREAMS")
    upstreams_config_path: Path | None = Field(default=None, alias="BLADE_AGENT_UPSTREAMS_CONFIG")
    oauth_config_yaml_path: Path | None = Field(default=None, alias="OAUTH_CONFIG_YAML_PATH")
    auth_fresh_ttl_seconds: float = 60.0
    auth_stale_ttl_seconds: float = 180.0
    auth_cache_max_entries: int = 65536
    http_connect_timeout_seconds: float = 5.0
    http_read_timeout_seconds: float = 300.0
    ws_open_timeout_seconds: float = 10.0
    health_path: str = "/health"
    public_base_url: str | None = Field(
        default=None,
        alias="BLADE_AGENT_GATEWAY_PUBLIC_BASE_URL",
    )
    cors_allow_origins_raw: str = Field(
        default="",
        alias="BLADE_AGENT_GATEWAY_CORS_ALLOW_ORIGINS",
    )
    cors_allow_origin_regex: str | None = Field(
        default=".*",
        alias="BLADE_AGENT_GATEWAY_CORS_ALLOW_ORIGIN_REGEX",
    )

    @property
    def upstreams(self) -> dict[str, str]:
        raw = self._load_upstreams_raw()
        upstreams: dict[str, str]
        if raw.startswith("{"):
            parsed = json.loads(raw)
            if not isinstance(parsed, dict):
                raise ValueError("BLADE_AGENT_UPSTREAMS JSON must be an object")
            upstreams = {
                str(key).strip(): str(value).strip().rstrip("/")
                for key, value in parsed.items()
                if str(key).strip() and str(value).strip()
            }
        else:
            values = [
                item.strip().rstrip("/")
                for item in raw.split(",")
                if item.strip()
            ]
            upstreams = {f"agent-{index}": value for index, value in enumerate(values)}
        if not upstreams:
            raise ValueError("at least one upstream is required")
        return upstreams

    @property
    def cors_allow_origins(self) -> list[str]:
        return [
            origin.strip().rstrip("/")
            for origin in self.cors_allow_origins_raw.split(",")
            if origin.strip()
        ]

    def _load_upstreams_raw(self) -> str:
        if self.upstreams_config_path is None:
            return self.upstreams_raw.strip()
        path = self.upstreams_config_path.expanduser()
        if not path.is_absolute():
            path = (Path.cwd() / path).resolve()
        return path.read_text(encoding="utf-8").strip()


def load_settings() -> Settings:
    settings = Settings()
    if settings.oauth_config_yaml_path is not None:
        os.environ["OAUTH_CONFIG_YAML_PATH"] = str(settings.oauth_config_yaml_path)
    return settings

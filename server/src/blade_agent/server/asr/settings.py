"""管理员可热更新的 ASR 配置。

配置持久化到平台用户的 preference 中。未保存配置时保持禁用，
管理员保存后，新的录音会在下一次 ``asr:start`` 立即读取最新配置。
"""

from __future__ import annotations

import json
from dataclasses import asdict, dataclass
from typing import Literal

from blade_agent.server.auth import PLATFORM_USER_ID, UserDB

AsrProvider = Literal["volcengine", "qwen"]
AsrApiMode = Literal["audio_transcriptions", "chat_completions"]

ASR_SETTINGS_KEY = "asr.settings"
_DEFAULT_RESOURCE_ID = "volc.seedasr.sauc.duration"


@dataclass(frozen=True, slots=True)
class AsrSettings:
    """一个录音会话使用的完整 ASR provider 配置。"""

    provider: AsrProvider = "volcengine"
    api_key: str = ""
    base_url: str = ""
    model: str = "qwen3-asr"
    language: str = "zh"
    api_mode: AsrApiMode = "audio_transcriptions"
    # 旧私有化 Qwen 部署依赖 SSE；默认值必须保持为 true，避免静默回归。
    stream: bool = True
    resource_id: str = _DEFAULT_RESOURCE_ID

    @property
    def enabled(self) -> bool:
        if self.provider == "qwen":
            return bool(self.base_url.strip())
        if self.provider == "volcengine":
            return bool(self.api_key.strip())
        # 未知 provider 只能保持禁用，绝不能误路由到某个默认服务。
        return False

    @classmethod
    def from_json(cls, raw: str) -> "AsrSettings | None":
        try:
            payload = json.loads(raw)
        except (TypeError, ValueError):
            return None
        if not isinstance(payload, dict):
            return None
        defaults = cls()
        provider = str(payload.get("provider", defaults.provider)).strip().lower()
        api_mode = str(payload.get("api_mode", defaults.api_mode)).strip().lower()
        if provider not in ("volcengine", "qwen") or api_mode not in (
            "audio_transcriptions",
            "chat_completions",
        ):
            return None
        stream_value = payload.get("stream", defaults.stream)
        if not isinstance(stream_value, bool):
            return None
        return cls(
            provider=provider,  # type: ignore[arg-type]
            api_key=str(payload.get("api_key", "")).strip(),
            base_url=str(payload.get("base_url", "")).strip(),
            model=str(payload.get("model", defaults.model)).strip() or defaults.model,
            language=str(payload.get("language", defaults.language)).strip()
            or defaults.language,
            api_mode=api_mode,  # type: ignore[arg-type]
            stream=stream_value,
            resource_id=str(payload.get("resource_id", defaults.resource_id)).strip()
            or defaults.resource_id,
        )


class AsrSettingsStore:
    """读写管理员保存的平台 ASR 运行时配置。"""

    def __init__(self, user_db: UserDB) -> None:
        self._user_db = user_db

    def load_saved(self) -> AsrSettings | None:
        raw = self._user_db.get_preference(PLATFORM_USER_ID, ASR_SETTINGS_KEY)
        return AsrSettings.from_json(raw) if raw is not None else None

    def load(self) -> AsrSettings:
        saved = self.load_saved()
        return saved if saved is not None else AsrSettings()

    def save(self, settings: AsrSettings) -> None:
        self._user_db.set_preference(
            PLATFORM_USER_ID,
            ASR_SETTINGS_KEY,
            json.dumps(asdict(settings), ensure_ascii=False, separators=(",", ":")),
        )

    def update(self, **changes: object) -> AsrSettings:
        current = self.load()
        values = asdict(current)
        previous_provider = current.provider
        for key, value in changes.items():
            if value is not None:
                values[key] = value.strip() if isinstance(value, str) else value
        # provider 切换时若管理员没有重新填写密钥，清掉旧 provider 的凭据，
        # 避免把 Qwen/SiliconFlow 密钥发送给 Volcengine（或反向发送）。
        if "provider" in changes and values["provider"] != previous_provider:
            if changes.get("api_key") is None:
                values["api_key"] = ""
            # 两个 provider 的地址协议不同；未重新填写时回到目标 provider 的默认值。
            if changes.get("base_url") is None:
                values["base_url"] = ""
        settings = AsrSettings(**values)  # type: ignore[arg-type]
        self.save(settings)
        return settings

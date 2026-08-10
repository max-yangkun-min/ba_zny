"""Runtime configuration for web access.

配置来自运行时设置（用户在界面上填），不读环境变量：
断网部署改不了环境变量，但改得了界面。
"""

from __future__ import annotations

from dataclasses import dataclass

DEFAULT_EXA_BASE_URL = "https://api.exa.ai"


@dataclass(frozen=True, slots=True)
class WebAccessConfig:
    """联网检索配置。`api_key` 为空表示这个部署没开联网检索。"""

    api_key: str = ""
    base_url: str = DEFAULT_EXA_BASE_URL
    proxy: str = ""

    @property
    def enabled(self) -> bool:
        return bool(self.api_key.strip())

    def normalized(self) -> WebAccessConfig:
        base_url = self.base_url.strip().rstrip("/") or DEFAULT_EXA_BASE_URL
        return WebAccessConfig(
            api_key=self.api_key.strip(),
            base_url=base_url,
            proxy=self.proxy.strip(),
        )

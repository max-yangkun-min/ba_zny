"""检查模型 API 是否可用（GET /models）。"""

from __future__ import annotations

from blade_agent.host.llm.config import EngineConfig

from ._common import CheckResult, model_config, new_client


async def run(cfg: EngineConfig) -> CheckResult:
    config = model_config(cfg)
    if not cfg.base_url:
        return ("fail", "BASE_URL 未配置", config, "设置 BASE_URL 为模型 API 地址")

    url = f"{cfg.base_url.rstrip('/')}/models"
    headers: dict[str, str] = {}
    if cfg.api_key:
        headers["Authorization"] = f"Bearer {cfg.api_key}"
    try:
        async with new_client(timeout=10) as client:
            resp = await client.get(url, headers=headers)
            resp.raise_for_status()
        return ("pass", f"{cfg.base_url} 可用", config, "")
    except Exception as exc:
        return (
            "fail",
            f"请求失败: {exc}",
            config,
            "检查 BASE_URL 是否正确、API_KEY 是否有效、网络是否可达",
        )

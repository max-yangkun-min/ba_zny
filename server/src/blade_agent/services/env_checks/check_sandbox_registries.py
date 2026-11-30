"""检查 SANDBOX_PIP_INDEX_URL 和 SANDBOX_NPM_CONFIG_REGISTRY 是否可达。"""

from __future__ import annotations

from blade_agent.host.llm.config import EngineConfig
from blade_agent.host.network_env import NetworkEnv

from ._common import CheckResult, new_client, strip_url_userinfo


async def run(
    config: EngineConfig,
    *,
    network_env: NetworkEnv = NetworkEnv.OFFLINE,
) -> CheckResult:
    pip_url = config.sandbox_pip_index_url
    npm_url = config.sandbox_npm_config_registry
    pip_display = strip_url_userinfo(pip_url or "")
    npm_display = strip_url_userinfo(npm_url or "")
    check_config: dict[str, object] = {
        "SANDBOX_PIP_INDEX_URL": pip_display,
        "SANDBOX_NPM_CONFIG_REGISTRY": npm_display,
    }
    if network_env != NetworkEnv.OFFLINE:
        return (
            "skip",
            f"{network_env.value} 在线环境使用平台自动包源，已忽略自定义包源",
            check_config,
            "",
        )
    if not pip_url and not npm_url:
        return ("skip", "未配置自定义包源，跳过检查", check_config, "")

    errors: list[str] = []
    async with new_client(timeout=5, verify=False) as client:
        if pip_url:
            try:
                resp = await client.get(pip_url)
                if resp.status_code >= 500:
                    errors.append(f"PIP 源返回 {resp.status_code}")
            except Exception as exc:
                errors.append(f"PIP 源 ({pip_display}) 不可达: {strip_url_userinfo(str(exc))}")
        if npm_url:
            try:
                resp = await client.get(npm_url)
                if resp.status_code >= 500:
                    errors.append(f"NPM 源返回 {resp.status_code}")
            except Exception as exc:
                errors.append(f"NPM 源 ({npm_display}) 不可达: {strip_url_userinfo(str(exc))}")
    if errors:
        return ("fail", "; ".join(errors), check_config, "检查设置的包源地址是否可用")

    passed = []
    if pip_url:
        passed.append("PIP 源")
    if npm_url:
        passed.append("NPM 源")
    return ("pass", f"{'、'.join(passed)}可达", check_config, "")

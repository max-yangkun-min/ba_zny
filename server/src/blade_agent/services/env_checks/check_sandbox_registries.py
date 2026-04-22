"""检查 SANDBOX_PIP_INDEX_URL 和 SANDBOX_NPM_CONFIG_REGISTRY 是否可达。"""

from __future__ import annotations

from blade_agent.host.vibe_coding import VibeCodingSettings

from ._common import CheckResult, new_client


async def run(vibe: VibeCodingSettings) -> CheckResult:
    pip_url = vibe.sandbox_pip_index_url
    npm_url = vibe.sandbox_npm_config_registry
    config: dict[str, object] = {
        "SANDBOX_PIP_INDEX_URL": pip_url or "",
        "SANDBOX_NPM_CONFIG_REGISTRY": npm_url or "",
    }
    if not pip_url and not npm_url:
        return ("skip", "未配置自定义包源，跳过检查", config, "")

    errors: list[str] = []
    async with new_client(timeout=5, verify=False) as client:
        if pip_url:
            try:
                resp = await client.get(pip_url)
                if resp.status_code >= 500:
                    errors.append(f"PIP 源返回 {resp.status_code}")
            except Exception as exc:
                errors.append(f"PIP 源 ({pip_url}) 不可达: {exc}")
        if npm_url:
            try:
                resp = await client.get(npm_url)
                if resp.status_code >= 500:
                    errors.append(f"NPM 源返回 {resp.status_code}")
            except Exception as exc:
                errors.append(f"NPM 源 ({npm_url}) 不可达: {exc}")
    if errors:
        return ("fail", "; ".join(errors), config, "检查包源地址是否正确、服务是否启动")

    passed = []
    if pip_url:
        passed.append("PIP 源")
    if npm_url:
        passed.append("NPM 源")
    return ("pass", f"{'、'.join(passed)}可达", config, "")

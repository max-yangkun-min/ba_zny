"""检查本地包代理源（PyPI / NPM）是否可达。"""

from __future__ import annotations

from blade_agent.host.llm.config import EngineConfig

from ._common import CheckResult, new_client


async def run(cfg: EngineConfig) -> CheckResult:
    from blade_agent.host.sandbox.docker_utils import LOCAL_NPM_REGISTRY, LOCAL_PIP_INDEX_URL

    config: dict[str, object] = {"SANDBOX_LOCAL_REGISTRY": cfg.sandbox_local_registry}
    if not cfg.sandbox_local_registry:
        return ("skip", "本地包代理未启用，跳过检查", config, "")

    pip_url = LOCAL_PIP_INDEX_URL.replace("host.docker.internal", "localhost")
    npm_url = LOCAL_NPM_REGISTRY.replace("host.docker.internal", "localhost")
    config["PIP_INDEX_URL"] = pip_url
    config["NPM_REGISTRY"] = npm_url

    errors: list[str] = []
    async with new_client(timeout=5, verify=False) as client:
        for label, url in [("PyPI 代理", pip_url), ("NPM 代理", npm_url)]:
            try:
                resp = await client.get(url)
                if resp.status_code >= 500:
                    errors.append(f"{label} 返回 {resp.status_code}")
            except Exception as exc:
                errors.append(f"{label} 不可达: {exc}")
    if errors:
        return ("fail", "; ".join(errors), config, "确保本地包代理服务已启动")
    return ("pass", "PyPI 代理和 NPM 代理均可达", config, "")

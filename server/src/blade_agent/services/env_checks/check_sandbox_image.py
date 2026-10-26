"""检查 BSS 沙盒配置；BA 不连接 Docker。"""

from __future__ import annotations

import os

from blade_agent.host.llm.config import EngineConfig

from ._common import CheckResult


async def run(cfg: EngineConfig) -> CheckResult:
    target = os.environ.get("BLADE_SERVICE_SANDBOX_URL", "").strip()
    config: dict[str, object] = {"BLADE_SERVICE_SANDBOX_URL": target}
    cluster = os.environ.get("BLADE_SANDBOX_CLUSTER_URL", "").strip()
    if cluster:
        config["BLADE_SANDBOX_CLUSTER_URL"] = cluster
    if not target and not cluster:
        return ("fail", "BSS 地址未配置", config, "设置 BLADE_SANDBOX_CLUSTER_URL 或 BLADE_SERVICE_SANDBOX_URL")
    return ("pass", "沙盒由 BSS 管理；镜像可用性由 BSS 在分配时校验", config, "")

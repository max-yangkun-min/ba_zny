"""检查沙箱 Docker 镜像是否存在。"""

from __future__ import annotations

from blade_agent.host.llm.config import EngineConfig

from ._common import CheckResult


async def run(cfg: EngineConfig) -> CheckResult:
    config: dict[str, object] = {
        "SANDBOX_IMAGE": cfg.sandbox_image,
    }
    image = cfg.sandbox_image
    if not image:
        return ("fail", "SANDBOX_IMAGE 未配置", config, "设置 SANDBOX_IMAGE 为沙箱镜像地址")
    try:
        import docker
        import docker.errors

        client = docker.from_env()
        try:
            client.images.get(image)
        finally:
            client.close()
        return ("pass", f"镜像 {image} 存在", config, "")
    except ImportError:
        return ("fail", "docker SDK 未安装", config, "运行 pip install docker 安装 Docker SDK")
    except docker.errors.ImageNotFound:
        return ("fail", f"镜像 {image} 不存在", config, f"运行 docker pull {image} 拉取镜像")
    except Exception as exc:
        return (
            "fail",
            f"Docker 连接失败: {exc}",
            config,
            "确保 Docker 已启动并且当前用户有权限访问 Docker",
        )

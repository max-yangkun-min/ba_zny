# 计算策略的离线运行环境

计算策略随包提供 Python stdio MCP 入口和依赖声明，运行时不联网安装依赖。
部署前，在能取得构建依赖的环境，以本部署实际使用的 BA 沙盒镜像构建扩展镜像：

```bash
docker build --build-arg SANDBOX_IMAGE=<本部署固定沙盒镜像> \
  -f apps/trade-advisor/deploy/Dockerfile.sandbox -t trade-advisor-sandbox:<固定版本> .
docker save trade-advisor-sandbox:<固定版本> > trade-advisor-sandbox.tar
```

将镜像随离线交付物传入目标环境，`docker load` 后按 BA 的部署配置设置为相应用户的新沙盒镜像。
保留原镜像配置用于回滚；已有沙盒不会因构建自动切换，不要直接删除用户沙盒或文件。
镜像沿用原沙盒 daemon 和启动契约，额外提供 `/opt/trade-advisor/strategy-python/bin/python`。
构建时安装的依赖来自策略的 `pyproject.toml`，不会在每次策略运行时下载。

也可在受控沙盒内预先准备依赖并设置 `TRADE_STRATEGY_PYTHON`。启动器核对真实安装版本和 FastMCP 导入，
支持之前已准备好的包内 `.venv`；缺运行时立即输出部署缺口，不尝试 PyPI、创建环境或反复重试。
市场来源是否可用仍由市场能力独立核验，依赖就绪不代表历史数据完整。

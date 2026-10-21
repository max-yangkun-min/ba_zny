# 独立公网部署

新部署位于 gpu11 `/opt/trade-advisor`，与旧 dev16、PA 和 BA 的目录、容器、数据分离。产品入口 `https://trade.bladeai.com.cn`，后端和浏览器授权固定使用 `https://agent.preview.bladeai.com.cn`。

从仓库根构建 `docker build -f apps/trade-advisor/deploy/Dockerfile -t trade-advisor:local .`。镜像构建同一 checkout 的 SDK、应用与 Python 环境，不在运行时下载依赖。Dockerfile 专用 ignore 排除本机数据、依赖和配置。通过 `deploy/compose.yaml` 启动，仅向 gpu11 本机发布 21031，行情网关 8767 不发布。

部署前复制 `deploy/config.production.example.json` 为应用根的 `config.local.json`，配置 `adminUserIds` 为管理员在预览认证服务中的稳定 ID（不是用户名）；密码、授权 token 不写入配置。`publicUrl` 控制请求来源和 Secure Cookie，必须与真实浏览器入口一致，`baUrl` 同时用于授权与后台 SDK。新建 `data` 并允许运行用户 uid=1000 读写；不要直接挂载旧密码登录数据库，也不要删除旧部署。

```sh
# 在 apps/trade-advisor 下操作
mkdir -p data
# 配置与 data 保留在独立部署目录，生产构建不包含它们
# 镜像 user node 的 uid 为 1000
sudo chown 1000:1000 data
docker compose -f deploy/compose.yaml up -d --build
docker compose -f deploy/compose.yaml ps
curl -fsS http://127.0.0.1:21031/api/health
```

Node 和 Python 的私有数据均为容器 `/app/data`，配置保持 `dataDir=/app/data`。裸机运行时使用工作目录下的 `data` 软链接确保两者指向同一持久目录，不把两套数据分别初始化。

公网反代由 blade-hq/blade-edge 的 `39/conf.d/trade-advisor.conf` 管理。确认新应用健康后安装路由，执行 nginx 校验再 reload；DNS、150 和证书无需修改。退出只撤销当前应用会话，不取消后台研究；禁用账号会撤销登录与任务能力。管理员 ID 配置改变后重启服务，已有登录的角色也同步更新。

备份必须一起保存整个 data（SQLite、加密 key、策略与文件）。更新镜像前备份，回退时镜像与数据使用同一批备份；不要运行 compose down -v 或清空 data。新建部署没有自动迁移旧密码账号的逻辑。

上线检查包括：公网 TLS、深链、匿名 API 401、登录/取消/重试、管理员身份、普通用户隔离、退出与刷新、真实策略研究。健康检查不能替代真实授权和研究验收。市场授权由应用管理员配置，缺少授权必须明确失败，不能用模拟行情替代。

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

# 226 百变 BA 联调环境

此环境用于 PR-A / PR-B 的真实 BA、runner、沙盒与生产 Web 验收。用户已授权替换 226 的 BA 调试部署，不涉及其他业务服务。沿用原有账号、服务凭据、workspace 与沙盒数据；本次未删除无关数据，也未制作备份。

## 当前入口与部署文件

- SSH：`ssh 226`（jige，192.168.120.226）。Web：`http://192.168.120.226:8020`，通过现有 BO 登录。
- 基础 compose：`/home/jige/blade-stack/docker-compose.yaml`。
- 生效覆盖：`/home/jige/blade-stack/docker-compose.baibian.json`。不叠加旧 `docker-compose.connector-test.json`，不再使用 fo-deploy 源码挂载。
- 部署根目录：`/home/jige/blade-stack/baibian-pr-a/`；源码、构建产物：其中 `source/`。
- 私密环境文件：`baibian-runtime.env`、`bss-runtime.env`，权限 0600。保留现有服务地址与凭据，不把内容写入仓库或验收附件。
- BA / runner 基础镜像仍为 `v2612.0.0-beta.67`，由当前分支源码、二进制和 Web dist 覆盖。公开 `/api/version` 仍显示基础镜像版本，不能用它证明源码提交。核对部署的 SHA256 清单与源码提交记录。

## 挂载与启动约定

基础 compose 的数据库、workspace、配置、插件授权与密钥挂载保留。覆盖文件另挂载以下路径，均为只读，源路径相对 `source/`：

| 容器 | 源路径 | 容器路径 |
|---|---|---|
| ba | `core/src`、`host/src`、`server/src` | 对应 `/app/core/src`、`/app/host/src`、`/app/server/src` |
| ba | `server/alembic`、`server/alembic.ini` | 对应 `/app/server/` 下同名路径 |
| ba | `builtin` | `/app/builtin`，包含原版包、内置技能、Linux CLI |
| ba | `web/apps/web/dist` | `/app/web/apps/web/dist` |
| ba | `docker/runtime` | `/app/docker/runtime` |
| ba | `docker/runtime/blade-agent-{go-routes,go-route-maps,proxy}.conf` | `/etc/nginx/` 下同名文件 |
| ba | `bin/ba` | `/usr/local/bin/ba` |
| ba | `python-deps` | `/app/baibian-deps` |
| runner-a | `bin/runner` | `/usr/local/bin/runner` |

BA 的 `PYTHONPATH=/app/baibian-deps:/app/core/src:/app/host/src:/app/server/src`。依赖层仅补基础镜像缺少的 `croniter==6.0.0`；dateutil、pytz、six 使用镜像内版本，勿用本机 venv 整体覆盖。

runner 的 entrypoint 显式覆盖为 `["/usr/local/bin/runner"]`；仅挂载该路径而保留基础 compose 的 `/opt/runner/runner` 入口，会继续运行旧程序。启动参数继承基础 compose。

在 226 执行：

```bash
cd /home/jige/blade-stack
# 仅首次替换运行部署时停止旧 BA / runner；不要执行 compose down。
docker compose -f docker-compose.yaml -f docker-compose.baibian.json stop runner-a ba
docker compose -f docker-compose.yaml -f docker-compose.baibian.json up -d --no-deps --force-recreate bss
docker compose -f docker-compose.yaml -f docker-compose.baibian.json up -d --no-deps --force-recreate ba runner-a
```

基础镜像启动脚本执行 Alembic。当前验收库为 SQLite，revision `f4323a1b2c3d`；生产 PostgreSQL 的迁移与包并发写另有本地 PostgreSQL 16 验证，不把 SQLite 运行视为 PG 运行证据。

## 沙盒服务

BSS 使用 `registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox-service:v2612.0.0-beta.16`，镜像 digest `sha256:7bfd04298d264ca89d1583495764361548b8fc2b420cf90b2b9665986713ec9e`。采用 host network、host pid；保留原 BSS 配置、Docker socket、`/opt/box/files`、`/home/jige/bss-data-226`，另挂载 `/var/lib/docker/volumes`。私密环境从旧部署完整解析后的配置保留；不能只读旧覆盖文件的 environment，env_file 中也有必需值。

验收账号 demo 的沙盒已按 BSS 命令迁移到 unix-v1，用户文件保留：

```bash
docker exec box-bss sandboxd runtime-assets verify --source-dir /usr/local/lib/blade-sandbox/runtime --json
docker exec box-bss sandbox-maintenance runtime-plan -config /etc/blade-sandbox/config.yaml --container blade-user-df1930d6-6a02-44ea-8d11-4ec90c420675-default
# 本次已执行，无需重复：
# docker exec box-bss sandbox-maintenance runtime-migrate -config /etc/blade-sandbox/config.yaml --container blade-user-df1930d6-6a02-44ea-8d11-4ec90c420675-default --confirmed
```

其他旧账号沙盒未一并迁移。PR-B 复用 demo 即可；换账号时先看 runtime-plan，按需迁移，不删除用户目录。

## PR-B 更新同一环境

在自己的已验证分支构建 SDK、Web 与受影响的 Go 目标，复制到上述 `source/`。Go 目标必须 `CGO_ENABLED=0 GOOS=linux GOARCH=amd64`；分别构建 `ba/cmd/ba`、`ba/cmd/runner` 与 `builtin/clis/blade-cli`（该 Go 模块根包）。不要复制本机 Mach-O 二进制。内置 CLI 放到 `source/builtin/clis/blade-cli/dist/blade`。

前端必须先在 `web/` 执行 `pnpm build` 并同步新的 dist；源码挂载不会替代生产构建。同步 core/host/server/builtin、Alembic 与 nginx 路由生成文件；只覆盖二进制时使用临时文件后 rename，随后重建对应容器，让 bind mount 指向新 inode。不要在运行中的挂载文件上原地截断写入。

使用同一对 compose 文件 `up -d --no-deps --force-recreate ba runner-a`。保存本次源码 SHA、文件 SHA256、启动时间与真实会话 ID。通过真实登录、runner 消费、沙盒工具和持久历史验证；容器 healthy 只表示启动检查通过。

验收附件位于开发机 `~/artifacts/baibian-pr-a/`，包含截图、录屏与脱敏运行日志。账号凭据、浏览器 storageState、token 均存于附件目录外，不作为交付内容。

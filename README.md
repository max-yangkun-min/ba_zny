# Blade Agent

面向业务工作的智能体产品，提供 Web、SDK 与沙盒执行能力。

## 从哪里开始

- 本地运行：[开发指南](docs/DEVELOPMENT.md)
- 架构边界与修改约定：[AGENTS.md](AGENTS.md)
- Go/Python 入口分工：[路由边界](ba/internal/server/README.md)
- 第三方接入：[集成示例](examples/README.md)
- 独立个人助手：[Personal Agent](apps/personal-agent/README.md)
- 离线环境：[离线部署指南](docs/DEPLOYMENT-offline.md)

依赖版本以 [pyproject.toml](pyproject.toml)、[web/package.json](web/package.json)
和各 Go 模块的 `go.mod` 为准。

## 快速开始

```bash
# 1. 安装 Python 依赖
uv sync

# 2. 配置环境变量
cp .env.example .env
# 编辑 .env，至少填写 API_KEY 和 BASE_URL

# 3. 启动后端（Go 网关 :8020 + Python 兜底 :18020）
./start_server.sh

# 4. 启动 Web 前端 (Vite, port 5927, 自动代理后端)
cd web && pnpm install && pnpm dev
```

完整配置与启动验证见[开发指南](docs/DEVELOPMENT.md)。
语音输入的安全来源要求与内网配置见[语音输入说明](docs/voice-input-intranet-setup.md)。

## Docker 镜像

镜像内的进程拓扑和探活方式以 [运行入口](docker/runtime/entrypoint.sh)
及 [nginx 模板](docker/runtime/nginx.conf.template) 为准；路由所有权见
[Go 入口边界](ba/internal/server/README.md)。

本地构建时，通过 BuildKit secret 提供你自己的 SSH 私钥（需有
`blade-hq/blade-oauth` 读取权限，按实际密钥路径调整）：

```bash
docker build -f cicd/Dockerfile -t blade-agent:latest \
  --secret id=blade_oauth_ssh_key,src="$HOME/.ssh/id_ed25519" .
```

CI 使用专用的只读 deploy key，保存在 `BLADE_OAUTH_READ_SSH_KEY` Actions Secret；
开发者不需要获取这把 CI 私钥。密钥只在 Go 构建步骤临时挂载，私有源码及下载缓存
在同一构建步骤结束前清理，不进入镜像层或导出的中间层缓存。
配置、权限与轮换说明见 [私有 Go SDK 构建设计](docs/specs/260908-private-go-sdk/design.md)。

运行并挂载持久化的前端配置、插件密钥与控制目录：

```bash
docker run --rm \
  -p 8020:8020 \
  -v blade-agent-frontend-config:/app/data/frontend_config \
  -v blade-agent-plugin-secrets:/app/data/plugin-secrets \
  -v blade-agent-plugin-control:/app/data/plugin-control \
  blade-agent:latest
```

插件数据库与 `blade-agent-plugin-secrets` 必须配套备份和恢复。升级替换容器时继续挂载原命名卷；单独保留数据库而丢失密钥会使已有凭据无法解密。Host 只读挂载 `blade-agent-plugin-control`，插件进程和沙盒不挂载私钥卷。

容器环境变量及覆盖行为查[运行时文件](docker/runtime/)。自定义容器命令时，
探活指向该容器自身，以验证当前进程的状态。

## 用户沙盒

不使用部署器时，按[独立接入BSS配置指南](docs/BSS_CONFIGURATION.md)配置BA连接，并说明runner如何接收准备绑定。部署器不是启动依赖。

用户云电脑由 `blade-sandbox-service`（BSS）独占创建、运行、监控、回收和升级。
Blade Agent 通过 BSS gRPC provider 执行命令及文件操作；BSS 的 `default_image_tag`
是新建用户沙盒的镜像版本。BA 不包含用户沙盒镜像的构建或发布输入，也不会在 BSS
未配置或不可用时回退到本机 Docker。

沙盒镜像 Dockerfile、依赖清单、构建脚本与镜像发布 workflow 均位于
[`blade-sandbox-service`](https://github.com/blade-hq/blade-sandbox-service)。BA 内置的
skills、Blade CLI 和 browserd 仍由 BA 提供，并通过 BSS 服务接口同步到用户沙盒。
运营分析的校验型临时容器是独立的一次性任务，不是用户云电脑；daemon 绑定会话也走其
独立运行时，两者都不能触碰 BSS 管理的用户容器或数据卷。

## 开发与交付

本地配置与运行见[开发指南](docs/DEVELOPMENT.md)，测试及 Git 约定见
[AGENTS.md](AGENTS.md)。功能和修复通过 PR 进入主分支。
发版规则只维护在 [release Skill](.claude/skills/release/SKILL.md)。

## 配置

从 [.env.example](.env.example) 开始，OAuth 配置使用
[配置模板](configs/oauth_config.example.yaml)。字段、默认值和校验行为以模板及其消费代码为准。

生产公开服务端点使用 `/etc/blade/endpoints.json`；部署网络内地址与浏览器公开地址
分别供服务端和浏览器使用。离线依赖、技能分发和旧本地技能源配置的处理见
[离线部署指南](docs/DEPLOYMENT-offline.md)。

Blade OS 用户目录按其解析出的身份使用。身份解析失败时返回明确错误。
跨服务工作区与挂载问题见[本地联调指南](docs/local-fullstack-debug.md)；修改或迁移持久数据前
先确认实际目录和使用者，再制定迁移步骤。

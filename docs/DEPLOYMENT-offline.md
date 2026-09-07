# 离线部署指南

## 简介

本文说明 Blade Agent 在完全离线场景下的部署方式：不接 Casdoor，不接 Skill Registry，认证走本地用户名密码，技能只从本地目录加载。

这套模式适用于客户内网演示、隔离网络验证、无法访问外部服务的 PoC 环境。它的目标不是替代完整在线部署，而是在没有外部依赖的前提下，把会话、对话、技能调用和前端使用流程完整跑通。

## 前置要求

- Python 3.12+
- UV
- Go 1.23+
- make（用于启动脚本构建内置 CLI）
- 已准备好本地技能目录，每个技能目录内容符合仓库当前的技能规范

如果要按本文方式本地启动 Web 前端，还需要：

- Node.js 20+
- pnpm

## `.env` 最小配置

先复制配置模板：

```bash
cp .env.example .env
```

离线部署至少需要填写以下变量：

```bash
# LLM
API_KEY=sk-your-key
BASE_URL=https://openrouter.ai/api/v1
MODEL_ID=minimax/minimax-m2.5

# Blade Hub（留空即不启用远程技能中心）
BLADE_SERVICE_HUB_URL=

# 本地技能源目录，多个路径按操作系统分隔：
# macOS / Linux 用冒号 :
# Windows 用分号 ;
BLADE_SKILL_PATHS=/path/to/skills:/path/to/more-skills

# 可选：远程技能下载缓存目录
# 未设置时，系统会使用 BLADE_SKILL_PATHS 中第一个可写目录
BLADE_SKILL_DOWNLOAD_CACHE=/path/to/skill-cache

# Server Auth
# blade-auth-client 0.4+ 走 yaml 配置；拷贝模板后改 4 个字段：
#   cp configs/oauth_config.example.yaml configs/oauth_config.yaml
# 非默认 OAuth YAML 路径可通过环境变量指向绝对路径：
# OAUTH_CONFIG_YAML_PATH=/srv/blade-agent/configs/oauth_config.yaml
BLADE_SERVICE_OAUTH_URL=http://127.0.0.1:19000
BLADE_AUTH_SESSION_SECRET=please-change-this-to-a-random-secret
```

说明：

- `BLADE_SERVICE_HUB_URL` 留空后，系统不会访问 Blade Hub HTTP 接口，相关入口明确显示未配置。
- `BLADE_SKILL_PATHS` 是离线模式下的核心配置。新建 Session 时，系统会把这里注册成功的技能快照到该 Session 的 `skill_root`。
- `BLADE_SKILL_DOWNLOAD_CACHE` 是可选项。只有在需要给“远程下载技能”预留缓存目录时才需要设置；纯离线部署通常可以不填。
- `configs/oauth_config.yaml` 是必填项；离线部署也需要本地可达的 Casdoor 服务，不再支持本地用户名/密码登录。生产通过 bind-mount 把 yaml 挂到 `OAUTH_CONFIG_YAML_PATH` 指向的绝对路径。
- 生产还必须把公开端点表挂载到 `/etc/blade/endpoints.json`；即使没有公开服务也要提供 `{"services": {}}`，缺失时 BA 拒绝启动。

## 启动步骤

### 1. 安装依赖

```bash
uv sync
```

### 2. 启动后端

必须使用启动脚本（它会启动 Go 网关并在 18020 启动 Python 兜底）：

```bash
./start_server.sh
```

不要使用 `--reload` 启动 Blade Agent 后端。后端运行时会写入 `workspace/` 会话文件；reload 监听到这些文件变化会重启进程，断开 WebSocket，导致发送消息停在中间态。

### 3. 启动 Web 前端

```bash
cd web
pnpm install
pnpm dev
```

前端默认地址为 `http://localhost:5927`，会自动把 `/api` 和 `/socket.io` 代理到 `http://localhost:8020`。

## 创建初始用户

沿用当前开发文档里的本地流程即可：

1. 打开 `http://localhost:5927`
2. 在登录页使用“注册”创建本地账号
3. 注册成功后直接登录并发送一条消息，确认 Agent 可以正常响应

Casdoor 未配置时，登录页会自动展示本地用户名密码表单；这就是离线部署下的默认认证方式。

## 运维注意

- 修改 `BLADE_SKILL_PATHS` 指向的技能源目录后，新建 Session 会自动带上最新快照。
- 如果希望当前正在使用的 Session 立即看到最新技能内容，在 Web 端点击技能面板的刷新按钮，或在 TUI 输入 `/skills resync`。
- `resync` 只刷新当前 Session 的技能快照，不影响会话历史。

## 为什么选择离线模式

离线模式的价值主要有三点：

- 客户内网或受限网络下可直接部署，不依赖 Casdoor 和 Skill Registry
- 技能内容完全由本地目录控制，便于演示前预装行业技能
- 不需要为演示环境额外搭建认证中心或技能中心，运维复杂度更低

它的边界也需要提前说明：

- 远程技能搜索、上传、下载、资源拉取等依赖 Skill Registry 的能力不可用
- 只能使用本地目录中已经准备好的技能
- 如果团队依赖统一的远程技能中心做分发、检索或内容治理，离线模式不覆盖这部分能力

因此，离线模式更适合“封闭环境下稳定可演示”的目标；如果需要统一技能中心、远程分发或在线协作，再切回完整在线部署即可。

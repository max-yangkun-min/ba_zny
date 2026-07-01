# 本地全家桶调试指南（Mock 模式）

本文档记录在本地用 Mock 鉴权模式启动完整 Blade 全家桶（blade-agent + blade-os + Gitea + skill-registry）的步骤和常见坑点。适用于测试 Factory V3 (app-dev) 等需要多服务协作的功能。

## 前置条件

- Docker（OrbStack 或 Docker Desktop）
- Python >= 3.12 + UV
- Node.js >= 20 + pnpm
- Go >= 1.22（编译 CLI）

## 服务启动顺序

```
1. Docker 引擎 (OrbStack)
2. blade-os (Docker, port 80)
3. skill-registry (Docker, port 8010)
4. Gitea (Docker, port 30030)       ← Factory V3 必需
5. blade-agent 后端 (uvicorn, port 8020)
6. blade-agent 前端 (Vite, port 5927)   ← 可选，有热更新
```

## 第一步：启动 Docker 服务

```bash
# 确认 OrbStack 正在运行
docker ps

# blade-os 和 skill-registry 通常已由 docker-compose 启动
# 确认它们 healthy：
docker ps --format 'table {{.Names}}\t{{.Status}}' | grep -E "blade-os|skill-registry"
```

## 第二步：启动 Gitea（Factory V3 必需）

Factory V3 (app-dev) 依赖 Gitea 作为代码仓库后端。

```bash
docker run -d \
  --name gitea \
  -p 30030:3000 \
  -e GITEA__database__DB_TYPE=sqlite3 \
  -e GITEA__server__ROOT_URL=http://localhost:30030/ \
  gitea/gitea:1.23
```

等待启动后完成安装：

```bash
sleep 5
# POST 安装（创建管理员 dev/dev12345）
curl -s -X POST 'http://localhost:30030/' \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -d 'db_type=sqlite3&db_path=%2Fdata%2Fgitea%2Fgitea.db&app_name=Gitea&repo_root_path=%2Fdata%2Fgitea%2Fgitea-repositories&run_user=git&domain=localhost&http_port=3000&app_url=http%3A%2F%2Flocalhost%3A30030%2F&log_root_path=%2Fdata%2Fgitea%2Flog&admin_name=dev&admin_passwd=dev12345&admin_confirm_passwd=dev12345&admin_email=dev%40local.dev'

# 验证
curl -s http://localhost:30030/api/v1/version
```

创建 API Token：

```bash
curl -s -X POST 'http://localhost:30030/api/v1/users/dev/tokens' \
  -u 'dev:dev12345' \
  -H 'Content-Type: application/json' \
  -d '{"name":"blade-agent","scopes":["all"]}'
# 记录返回的 sha1 值
```

**版本要求**：Gitea >= 1.23。1.22 版本的分支保护 API 不兼容，会导致项目 bootstrap 返回 502。

## 第三步：配置环境变量

### .env 文件（blade-agent 项目根目录）

确保以下配置存在：

```bash
# Mock 鉴权（跳过 Casdoor）
OAUTH_CONFIG_YAML_PATH=configs/oauth_config.mock.yaml

# Blade OS 集成（发布应用到桌面）
BLADE_OS_BASE_URL=http://localhost:80
BLADE_OS_SERVICE_TOKEN=local-test-token   # 从 blade-os 容器的 env 获取

# Skill Registry
SKILL_REGISTRY_URL=http://127.0.0.1:8010
```

### 平台环境变量（通过 API 设置，存入 SQLite）

启动后端后，通过 API 设置 Gitea 配置：

```bash
curl -X PUT http://localhost:8020/api/admin/env/global \
  -H 'Content-Type: application/json' \
  -d '{"env":{"GITEA_URL":"http://localhost:30030","GITEA_TOKEN":"<你的token>"}}'
```

或者在 UI 中设置：右上角用户菜单 → 设置 → 环境变量 → 平台 tab。

## 第四步：启动 blade-agent

```bash
# 安装依赖
uv sync

# 启动后端（禁止使用 --reload）
uv run uvicorn blade_agent.server.app:create_app --factory --host 0.0.0.0 --port 8020

# 启动前端（可选，有热更新）
cd web && pnpm install && pnpm dev
```

登录方式：Mock 模式下用户名/密码为 `dev` / `dev`。

## 常见坑点

### 1. 杀进程误杀 OrbStack

**不要**用 `kill $(lsof -nP -tiTCP:8020 -sTCP:LISTEN)` 杀后端——OrbStack 的端口转发进程也以 LISTEN 状态出现，盲杀会导致 Docker 引擎挂掉。

正确做法：
```bash
lsof -nP -iTCP:8020 -sTCP:LISTEN   # 先看清进程名
kill <只杀 python/uvicorn 的 PID>
```

### 2. Gitea 版本不兼容

Gitea < 1.23 的分支保护 API 与 blade-agent 不兼容，项目 bootstrap 时 `bash .agents/skills/agent_board/scripts/bootstrap_project.sh` 会返回 502。使用 Gitea >= 1.23。

### 3. API Key 未自动创建

Mock 模式下首次登录会自动创建一个名为"系统自动创建（Mock 模式）"的 API Key（`sk-blade-v3-` 前缀）。如果设置页面的 API Keys 为空，检查后端日志中 `provision_user` 相关报错。

### 4. blade deploy 后前端不可访问

如果部署后访问应用只看到 JSON API 而不是前端页面，原因是后端代码没有 `StaticFiles` mount。模板 `backend/app.py` 已内置自动检测逻辑（检查 `../frontend/dist/` 目录），如果仍不生效，在对话中要求智能体"修复后端代码，用 StaticFiles 挂载 frontend/dist"。

### 5. 发布到 Blade OS 桌面图标不出现

需要同时配置 `BLADE_OS_BASE_URL` 和 `BLADE_OS_SERVICE_TOKEN`。Service token 从 blade-os 容器获取：
```bash
docker exec blade-os env | grep BLADE_OS_SERVICE_TOKEN
```

### 6. configs 目录在 worktree 中不共享

Git worktree 不共享 gitignored 的 `configs/` 目录。需要手动 symlink：
```bash
ln -s <主仓库>/configs <worktree>/configs
```

### 7. 前端构建后才能测试部署

Vite dev server (5927) 仅用于开发。blade-os 桌面打开 blade-agent 时访问的是 8020 端口，需要 `cd web && pnpm build` 构建静态产物。

## 端口速查

| 端口 | 服务 |
|------|------|
| 80 | Blade OS（桌面入口） |
| 8020 | Blade Agent（API + Web） |
| 5927 | Vite Dev Server（开发用） |
| 8010 | Skill Registry |
| 30030 | Gitea |
| 21000-21008 | 沙盒端口映射 |
| 25001-25010 | 部署应用端口映射 |

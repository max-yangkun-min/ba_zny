# 本地全家桶调试指南（Mock 模式）

本文档记录在本地用 Mock 鉴权模式启动 Blade 全家桶（blade-agent + blade-os + skill-registry）的步骤和常见坑点。Factory V3 直接使用用户选择或智能体创建的 Workspace，不依赖平台内部 Git 服务。

## 前置条件

- Docker（OrbStack 或 Docker Desktop）
- Python >= 3.12 + UV
- Node.js >= 20 + pnpm
- Go >= 1.23（启动脚本会编译 CLI 并启动 Go 网关）

## 服务启动顺序

```
1. Docker 引擎 (OrbStack)
2. blade-os (Docker, port 80)
3. skill-registry (Docker, port 8010)
4. blade-agent 后端（Go 网关 :8020，Python 兜底 :18020）
5. blade-agent 前端 (Vite, port 5927)   ← 可选，有热更新
```

## 第一步：启动 Docker 服务

```bash
# 确认 OrbStack 正在运行
docker ps

# blade-os 和 skill-registry 通常已由 docker-compose 启动
# 确认它们 healthy：
docker ps --format 'table {{.Names}}\t{{.Status}}' | grep -E "blade-os|skill-registry"
```

## 第二步：配置环境变量

### .env 文件（blade-agent 项目根目录）

确保以下配置存在：

```bash
# Mock 鉴权（跳过 Casdoor）
OAUTH_CONFIG_YAML_PATH=configs/oauth_config.mock.yaml

# Blade OS 集成（发布应用到桌面）
BLADE_SERVICE_OS_URL=http://localhost:80
BLADE_OS_SERVICE_TOKEN=local-test-token   # 从 blade-os 容器的 env 获取

# 用户云电脑由 BSS 提供，BA 和 BSS 必须解析到同一个 OS 用户目录
BLADE_SERVICE_SANDBOX_URL=127.0.0.1:9090
BLADE_SANDBOX_SERVICE_TOKEN=<与 BSS 相同的服务 token>

# Blade Hub
BLADE_SERVICE_HUB_URL=http://127.0.0.1:8010
```

通过部署器启动时，BSS 的 OS 地址与文件挂载由模板负责，无需手填。直接在宿主机启动 BSS 进程时，给它提供 `BLADE_SERVICE_OS_URL`、`BLADE_OS_SERVICE_TOKEN`，并确保 BSS 与 BA 都能看到宿主机 `/opt/box/files/users`。BSS 仍通过 Docker 创建用户沙盒。BSS 未连接 OS 时会使用独立 Docker volume，沙盒 `/root` 看不到 OS 文件管理器和 BA 会话工作区中的文件。

## 第三步：启动 blade-agent

```bash
# 安装依赖
uv sync

# 启动后端（禁止使用 --reload）
./start_server.sh

# 启动前端（可选，有热更新）
cd web && pnpm install && pnpm dev
```

登录方式：Mock 模式下用户名/密码为 `dev` / `dev`。

## 常见坑点

### 1. 杀进程误杀 OrbStack

测试结束时优先在运行 `./start_server.sh` 的终端按 `Ctrl-C`，让脚本同时停止 Go 网关和 Python 兜底。

**不要**用 `kill $(lsof -nP -tiTCP:8020 -sTCP:LISTEN)` 杀后端——OrbStack 的端口转发进程也以 LISTEN 状态出现，盲杀会导致 Docker 引擎挂掉。

正确做法：
```bash
lsof -nP -iTCP:8020 -sTCP:LISTEN   # 先看清进程名
kill <只杀 start_server.sh/Go 网关的 PID，或直接终止启动脚本>
```

### 2. API Key 未自动创建

Mock 模式下首次登录会自动创建一个名为"系统自动创建（Mock 模式）"的 API Key（`sk-blade-v3-` 前缀）。如果设置页面的 API Keys 为空，检查后端日志中 `provision_user` 相关报错。

### 3. blade deploy 后前端不可访问

如果部署后访问应用只看到 JSON API 而不是前端页面，原因是后端代码没有 `StaticFiles` mount。模板 `backend/app.py` 已内置自动检测逻辑（检查 `../frontend/dist/` 目录），如果仍不生效，在对话中要求智能体"修复后端代码，用 StaticFiles 挂载 frontend/dist"。

### 4. 发布到 Blade OS 桌面图标不出现

需要同时配置 `BLADE_SERVICE_OS_URL` 和 `BLADE_OS_SERVICE_TOKEN`。Service token 从 blade-os 容器获取：
```bash
docker exec blade-os env | grep BLADE_OS_SERVICE_TOKEN
```

### 5. configs 目录在 worktree 中不共享

Git worktree 不共享 gitignored 的 `configs/` 目录。需要手动 symlink：
```bash
ln -s <主仓库>/configs <worktree>/configs
```

### 6. 前端构建后才能测试部署

Vite dev server (5927) 仅用于开发。blade-os 桌面打开 blade-agent 时访问的是 8020 端口，需要 `cd web && pnpm build` 构建静态产物。

## 端口速查

| 端口 | 服务 |
|------|------|
| 80 | Blade OS（桌面入口） |
| 8020 | Blade Agent（API + Web） |
| 5927 | Vite Dev Server（开发用） |
| 8010 | Skill Registry |
| 21000-21008 | 沙盒端口映射 |
| 25001-25010 | 部署应用端口映射 |

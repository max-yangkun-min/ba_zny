---
name: fullstack-test
description: Mock 模式下全家桶端到端测试：启动服务 → Factory V3 创建项目 → 智能体开发 → 部署发布 → Blade OS 验证。当用户说"全流程测试"、"端到端测试"、"E2E test"、"跑一遍全家桶"时触发。
allowed-tools: Bash, Read, Agent
---

# Mock 全家桶端到端测试

使用 Mock 鉴权模式（跳过 Casdoor），在本地验证 Blade Agent 全流程：从 Factory V3 创建项目 → 智能体开发 → 部署发布 → Blade OS 桌面出现图标并能跳转。

## 前置条件

- Docker（OrbStack 或 Docker Desktop）已运行
- Python >= 3.12 + UV
- Node.js >= 20 + pnpm
- Go >= 1.22（如需编译 CLI）

## 服务清单与启动顺序

```
1. Docker 引擎 (OrbStack)
2. blade-os        (Docker, port 80)     ← 桌面入口
3. skill-registry  (Docker, port 8010)   ← 技能搜索
4. Gitea           (Docker, port 30030)  ← Factory V3 代码仓库
5. blade-agent 后端 (uvicorn, port 8020)
6. blade-agent 前端 (Vite, port 5927)    ← 可选，有热更新
```

## 第一步：确认 Docker 服务

```bash
docker ps --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}' | grep -E "blade-os|skill-registry|gitea"
```

需要看到 blade-os (port 80)、skill-registry (port 8010) 都是 healthy。如果没启动，参考各项目的 docker-compose。

### Gitea（Factory V3 必需）

如果 Gitea 容器不存在：

```bash
docker run -d \
  --name gitea \
  -p 30030:3000 \
  -e GITEA__database__DB_TYPE=sqlite3 \
  -e GITEA__server__ROOT_URL=http://localhost:30030/ \
  gitea/gitea:1.23

sleep 5

# POST 安装（创建管理员 dev/dev12345）
curl -s -X POST 'http://localhost:30030/' \
  -H 'Content-Type: application/x-www-form-urlencoded' \
  -d 'db_type=sqlite3&db_path=%2Fdata%2Fgitea%2Fgitea.db&app_name=Gitea&repo_root_path=%2Fdata%2Fgitea%2Fgitea-repositories&run_user=git&domain=localhost&http_port=3000&app_url=http%3A%2F%2Flocalhost%3A30030%2F&log_root_path=%2Fdata%2Fgitea%2Flog&admin_name=dev&admin_passwd=dev12345&admin_confirm_passwd=dev12345&admin_email=dev%40local.dev'
```

**版本要求**：Gitea >= 1.23。1.22 版本的分支保护 API 与 blade-agent 不兼容，项目 bootstrap 会返回 502。

创建 API Token：

```bash
curl -s -X POST 'http://localhost:30030/api/v1/users/dev/tokens' \
  -u 'dev:dev12345' \
  -H 'Content-Type: application/json' \
  -d '{"name":"blade-agent","scopes":["all"]}'
# 记录返回的 sha1 值
```

## 第二步：配置环境变量

### .env 文件（blade-agent 项目根目录）

```bash
# Mock 鉴权（跳过 Casdoor，自动登录）
OAUTH_CONFIG_YAML_PATH=configs/oauth_config.mock.yaml

# Blade OS 集成（发布应用到桌面）
BLADE_OS_BASE_URL=http://localhost:80
BLADE_OS_SERVICE_TOKEN=local-test-token   # 从 blade-os 容器获取：docker exec blade-os env | grep BLADE_OS_SERVICE_TOKEN

# Skill Registry
SKILL_REGISTRY_URL=http://127.0.0.1:8010
```

### 平台环境变量（Gitea 配置，启动后端后设置）

通过 API 设置（需要先在浏览器中完成 mock 登录以获取 cookie）：

**注意**：`GITEA_URL` 必须使用 `http://host.docker.internal:30030` 而非 `http://localhost:30030`。因为智能体在 Docker 沙盒内运行，`localhost` 指向沙盒容器自身，不是宿主机。服务端自身调用 Gitea API 时会自动将 `host.docker.internal` 改写回 `localhost`。

```bash
# 方式一：通过浏览器 JS Console（已登录状态下）
fetch('/api/admin/env/global', {
  method: 'PUT',
  headers: {'Content-Type': 'application/json'},
  body: JSON.stringify({env: {GITEA_URL: 'http://host.docker.internal:30030', GITEA_TOKEN: '<你的token>'}})
})

# 方式二：通过 curl（需要从浏览器复制 blade_token cookie）
curl -X PUT http://localhost:8020/api/admin/env/global \
  -H 'Content-Type: application/json' \
  -H 'Cookie: blade_token=<token>' \
  -d '{"env":{"GITEA_URL":"http://host.docker.internal:30030","GITEA_TOKEN":"<你的token>"}}'
```

## 第三步：启动 blade-agent

```bash
# 安装依赖
uv sync

# 启动后端（禁止使用 --reload，会监听 workspace/ 写入导致重启）
uv run uvicorn blade_agent.server.app:create_app --factory --host 0.0.0.0 --port 8020

# 启动前端（可选，有热更新）
cd web && pnpm install && pnpm dev
```

### Mock 登录验证

- 打开 `http://localhost:5927`（或 8020）
- Mock 模式下 `mock_login_page: false` → 自动登录，无需输入密码
- 页面右上角显示 "Local Dev" 即为成功

## 第四步：Factory V3 创建项目

1. 左侧栏点击 **"应用开发"** → 进入项目列表页（`/projects`）
2. 点击 **"+ 新建项目"**
3. 填写项目名称和描述（如"测试计数器" + "简单的计数器应用"）
4. 点击 **"交给智能体创建"**

智能体会自动：
- 在 Gitea 创建仓库
- 初始化项目代码
- 保护 main 分支

## 第五步：发送开发指令

在项目对话页面输入开发需求，例如：

```
请开发这个计数器应用，完成后部署发布
```

智能体会自动完成开发、部署流程。等待约 1-2 分钟。

## 第六步：验证

### 6.1 验证部署应用

```bash
# 检查部署容器
docker ps --format 'table {{.Names}}\t{{.Ports}}' | grep blade-deploy

# 验证应用可访问
curl -s -o /dev/null -w "%{http_code}" http://localhost:25005  # 或智能体报告的端口
```

### 6.2 验证 Blade OS 桌面图标

1. 打开 `http://localhost:80`（Blade OS 桌面）
2. 查看是否出现新应用图标（带"自有应用"标签）
3. 点击图标，确认跳转 URL 正确

### 6.3 如果图标不出现 → 手动注册

Blade OS 自动注册有时会失败（后端日志显示 `Blade OS install failed`）。可手动注册：

```bash
curl -s -X POST 'http://localhost:80/api/v1/apps/install' \
  -H 'Authorization: Bearer local-test-token' \
  -H 'Content-Type: application/json' \
  -d '{
    "id": "blade-app-<session-id>",
    "title": "<应用名称>",
    "type": "external",
    "externalUrl": "http://{HOST}:<port>",
    "openIn": "newTab",
    "icon": {"text": "🔢"}
  }'
```

其中 `{HOST}` 保留原样（Blade OS 会替换为实际 hostname），`<port>` 从部署容器映射中获取。

## 常见坑点

### 1. configs/ 目录在 worktree 中不共享

Git worktree 不共享 gitignored 的 `configs/` 目录。后端启动时找不到 `oauth_config.mock.yaml` 会导致登录 500 错误。

```bash
# 解决：手动 symlink
ln -s <主仓库>/configs <worktree>/configs
```

### 2. 杀端口进程误杀 OrbStack

**不要** `kill $(lsof -nP -tiTCP:8020 -sTCP:LISTEN)`——会杀掉 OrbStack 端口转发进程，导致 Docker 引擎挂掉。

```bash
# 正确做法：先看清进程名
lsof -nP -iTCP:8020 -sTCP:LISTEN
kill <只杀 python/uvicorn 的 PID>
```

### 3. Gitea 版本不兼容

Gitea < 1.23 的分支保护 API 不兼容，项目 bootstrap 时 `blade kanban project bootstrap` 会返回 502。

### 4. Blade OS 图标注册失败

后端日志如果出现 `Blade OS install failed; keeping app container without icon`，说明应用已部署但注册到 Blade OS 桌面失败。原因可能是：

- `BLADE_OS_BASE_URL` 或 `BLADE_OS_SERVICE_TOKEN` 未配置
- Service token 与 blade-os 容器内的不一致（通过 `docker exec blade-os env | grep BLADE_OS_SERVICE_TOKEN` 获取正确值）
- Blade OS 容器内部路由变更

此时应用容器已在运行，可通过端口直接访问，图标可手动注册（见第六步 6.3）。

### 5. 前端 dev server 与构建产物

- Vite dev server (`localhost:5927`) 仅用于开发热更新
- Blade OS 桌面打开 blade-agent 时访问的是 `8020` 端口，需要 `cd web && pnpm build` 构建静态产物
- 测试部署应用不需要前端构建——部署的应用有自己独立的容器和端口

### 6. 平台环境变量通过 API 设置

GITEA_URL 和 GITEA_TOKEN 不是写在 .env 里的，而是通过 `/api/admin/env/global` API 设置到 SQLite 中。需要先完成 mock 登录获取 cookie 才能调用此 API。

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

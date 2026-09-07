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
- Go >= 1.23（启动脚本会编译 CLI 并启动 Go 网关）

## 镜像版本要求

每次测试前先确认最新 release 版本：

```bash
gh release list -R blade-hq/skill-registry --limit 1
gh release list -R blade-hq/blade-os --limit 1
```

当前已验证的版本组合：
- **Skill Registry**: `registry.cn-beijing.aliyuncs.com/bladeai/skill-registry:v0.4.1`
- **Blade OS**: `registry.cn-beijing.aliyuncs.com/bladeai/blade-os:v0.2.35`
- **Gitea**: `gitea/gitea:1.23`（必须 >= 1.23，1.22 的分支保护 API 不兼容）

## 服务清单与启动顺序

```
1. Docker 引擎 (OrbStack)
2. Gitea           (Docker, port 30030)  ← Factory V3 代码仓库（先启动，SR 依赖）
3. skill-registry  (Docker, port 8010)   ← 技能搜索
4. blade-os        (Docker, port 80)     ← 桌面入口
5. blade-agent 后端（Go 网关 :8020，Python 兜底 :18020）
6. blade-agent 前端 (Vite, port 5927)    ← 可选，有热更新
```

## 第一步：启动 Docker 服务

### 1.1 Gitea

```bash
docker run -d --name gitea \
  -p 30030:3000 \
  -e GITEA__database__DB_TYPE=sqlite3 \
  -e GITEA__server__ROOT_URL=http://host.docker.internal:30030/ \
  -e GITEA__security__INSTALL_LOCK=true \
  -e GITEA__service__DISABLE_REGISTRATION=true \
  gitea/gitea:1.23

sleep 8

# 创建 admin 用户（必须用 git 用户执行，否则报 "not supposed to be run as root"）
docker exec -u git gitea gitea admin user create \
  --admin --username admin --password admin123 \
  --email admin@local --must-change-password=false

# 创建 API Token
curl -s -X POST 'http://localhost:30030/api/v1/users/admin/tokens' \
  -u 'admin:admin123' \
  -H 'Content-Type: application/json' \
  -d '{"name":"blade-agent","scopes":["all"]}'
# 记录返回的 sha1 值，后面要用
```

**关键点**：
- 必须设 `INSTALL_LOCK=true`，否则重启后 Gitea 回到安装页，API 全部 404
- 创建用户必须 `docker exec -u git`，root 用户运行 gitea CLI 会报错
- `ROOT_URL` 用 `host.docker.internal` 确保沙盒容器能访问

### 1.2 Skill Registry

```bash
docker run -d --name skill-registry \
  --network host \
  -e PORT=8010 \
  -e GITEA_BASE_URL=http://localhost:30030 \
  -e OAUTH_MOCK=true \
  -e OAUTH_MOCK_USER_SUB=-1 \
  -e OAUTH_MOCK_USER_EMAIL=dev@local \
  -e OAUTH_MOCK_USER_NAME="Local Dev" \
  -e OAUTH_MOCK_USER_PREFERRED_USERNAME=dev \
  -e OAUTH_MOCK_USER_PASSWORD=dev \
  -e EMBEDDING_PROVIDER=openai_compatible \
  -e EMBEDDING_BASE_URL=http://gpu22:30010/v1 \
  -e EMBEDDING_API_KEY=sk-local \
  -e EMBEDDING_MODEL=bge-m3 \
  -e LOG_LEVEL=INFO \
  registry.cn-beijing.aliyuncs.com/bladeai/skill-registry:v0.4.1

sleep 8
curl -s http://localhost:8010/api/health  # 应返回 {"status":"ok",...}
```

**关键点**：
- 必须 `--network host`（SR 需要访问宿主机的 Gitea 和 embedding 服务）
- `EMBEDDING_BASE_URL` 指向可用的 embedding 服务（gpu22 或本地）
- Mock OAuth 参数必须与 BA 的 mock 配置一致（相同 sub/email），否则跨服务 SSO 不通

### 1.3 Blade OS

```bash
docker run -d --name blade-os \
  --network host \
  -e ENV=development \
  -e BLADE_AGENT_URL=http://localhost:8020 \
  -e BLADE_OS_SERVICE_TOKEN=local-test-token \
  -e OAUTH_MOCK=true \
  -e OAUTH_MOCK_USER_SUB=-1 \
  -e OAUTH_MOCK_USER_EMAIL=dev@local \
  -e OAUTH_MOCK_USER_NAME="Local Dev" \
  -e OAUTH_MOCK_USER_PREFERRED_USERNAME=dev \
  -e OAUTH_MOCK_USER_PASSWORD=dev \
  registry.cn-beijing.aliyuncs.com/bladeai/blade-os:v0.2.35

sleep 5
curl -s -o /dev/null -w "HTTP %{http_code}" http://localhost:80/  # 应返回 200
```

**关键点**：
- `BLADE_OS_SERVICE_TOKEN` 必须与 BA 的 .env 中 `BLADE_OS_SERVICE_TOKEN` 一致
- `--network host` 让 Blade OS 直接监听 80 端口

### 1.4 确认所有服务

```bash
echo "Gitea:  $(curl -s -o /dev/null -w '%{http_code}' http://localhost:30030/)"
echo "SR:     $(curl -s http://localhost:8010/api/health 2>/dev/null | head -1)"
echo "OS:     $(curl -s -o /dev/null -w '%{http_code}' http://localhost:80/)"
```

## 第二步：配置环境变量

### .env 文件（blade-agent 项目根目录）

```bash
# Mock 鉴权（跳过 Casdoor，自动登录）
OAUTH_CONFIG_YAML_PATH=configs/oauth_config.mock.yaml

# Blade OS 集成
BLADE_SERVICE_OS_URL=http://localhost:80
BLADE_OS_SERVICE_TOKEN=local-test-token

# Blade Hub
BLADE_SERVICE_HUB_URL=http://127.0.0.1:8010

# Gitea（也可以通过平台 API 设置，见下方）
GITEA_URL=http://localhost:30030
GITEA_TOKEN=<第一步创建的 token>
```

### 平台环境变量（可选，通过 API 设置）

Gitea 配置也可以通过 API 设为平台级环境变量（所有用户共享，且沙盒内自动注入 `host.docker.internal`）：

**注意**：通过 API 设置时，`GITEA_URL` 必须用 `http://host.docker.internal:30030`。沙盒容器内 `localhost` 指向容器自身，不是宿主机。

```bash
# 先登录获取 cookie
STATE=$(curl -s http://localhost:8020/api/auth/login | grep 'name="state"' | sed 's/.*value="//' | sed 's/".*//')
curl -s -L -c /tmp/ba-cookie.txt -X POST http://localhost:8020/api/auth/login \
  -H "Content-Type: application/x-www-form-urlencoded" \
  -d "username=dev&password=dev&state=$STATE" -o /dev/null
COOKIE=$(grep blade_token /tmp/ba-cookie.txt | awk '{print $NF}')

# 设置平台环境变量
curl -X PUT http://localhost:8020/api/admin/env/global \
  -H "Content-Type: application/json" \
  -H "Cookie: blade_token=$COOKIE" \
  -d '{"env":{"GITEA_URL":"http://host.docker.internal:30030","GITEA_TOKEN":"<token>"}}'
```

## 第三步：启动 blade-agent

```bash
uv sync

# 启动后端（禁止 --reload，会监听 workspace/ 写入导致重启）
./start_server.sh

# 启动前端（可选）
cd web && pnpm install && pnpm dev
```

### Mock 登录验证

- 打开 `http://localhost:5927`（或 8020）
- `mock_login_page: false` → 自动登录；`mock_login_page: true` → 需要输入 dev/dev
- 页面右上角显示 "Local Dev" 即为成功
- 输入框下方应显示 "已安装 N 个技能"（表示 SR 已连接），而非 "尚未登录技能商店"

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
docker ps --format 'table {{.Names}}\t{{.Ports}}' | grep blade-deploy
curl -s -o /dev/null -w "%{http_code}" http://localhost:25005  # 或智能体报告的端口
```

### 6.2 验证 Blade OS 桌面图标

1. 打开 `http://localhost:80`
2. 查看是否出现新应用图标（带"自有应用"标签）
3. 点击图标确认跳转正确

### 6.3 如果图标不出现 → 手动注册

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

## 常见坑点

### 1. configs/ 目录在 worktree 中不共享

Git worktree 不共享 gitignored 的 `configs/` 目录。后端启动找不到 `oauth_config.mock.yaml` 会 500。

```bash
ln -s <主仓库>/configs <worktree>/configs
```

### 2. 杀端口进程误杀 OrbStack

测试结束时优先在运行 `./start_server.sh` 的终端按 `Ctrl-C`，让脚本同时停止 Go 网关和 Python 兜底。

**不要** `kill $(lsof -nP -tiTCP:8020 -sTCP:LISTEN)`——会杀掉 OrbStack 端口转发进程。

```bash
lsof -nP -iTCP:8020 -sTCP:LISTEN   # 先看清进程名
kill <只杀 start_server.sh/Go 网关的 PID，或直接终止启动脚本>
```

### 3. Mock 登出跳转到不存在的 OAuth server

Mock 模式下点登出会跳转到 `localhost:19000/logout`（不存在）。切换用户时直接访问 `/api/auth/login` 重新登录即可。

### 4. Blade OS 图标注册失败

检查 `BLADE_SERVICE_OS_URL` 和 `BLADE_OS_SERVICE_TOKEN` 是否一致。失败时应用容器已在运行，可通过端口直接访问。

### 5. Gitea < 1.23 不兼容

分支保护 API 变更，`blade kanban project bootstrap` 会返回 502。

### 6. SR 不同版本配置差异大

- v0.2.x 及之前：用 `SKILL_PATHS` 本地目录模式
- v0.3.x+：需要 Gitea 后端
- v0.4.x+：需要 Gitea + OAuth mock 参数一致

## 端口速查

| 端口 | 服务 |
|------|------|
| 80 | Blade OS |
| 8010 | Skill Registry |
| 8020 | Blade Agent API |
| 5927 | Vite Dev Server |
| 30030 | Gitea |
| 21000-21008 | 沙盒端口 |
| 25001-25010 | 部署应用端口 |


## 哨兵断言:软件工厂模板封面(BA↔BH 形状契约)

模板路由形状(BA 转发 BH 的 /api/software-factory)历史上翻车四次(#1716/#1829/#1952/#1993),
每次表现都是封面全量 404 且无任何报错。全家桶起好、完成上文的 mock 登录(cookie 在
/tmp/ba-cookie.txt)之后必须跑:

```bash
# 1. 模板列表第一条的 id 和 cover(id 是 BH 下发的路由键,原样使用,不要拆解)
curl -s -b /tmp/ba-cookie.txt "http://localhost:8020/api/app-dev/templates?limit=1"   | python3 -c 'import json,sys; t=json.load(sys.stdin)["items"][0]; print(t["id"], t["cover"])'
# 2. 用上面输出的 <id> <cover> 原样拼素材 URL,必须 200:
curl -s -b /tmp/ba-cookie.txt -o /dev/null -w "%{http_code}\n"   "http://localhost:8020/api/app-dev/templates/<id>/media/<cover>"
```

404 即 BA/BH 形状不一致,按 tests/test_app_dev_templates.py 里
test_media_route_forwards_template_id_verbatim_to_hub 的注释排查。

# 开发环境启动指南

本文档说明如何在本地启动 Blade Agent 全套服务进行开发。

## 包结构

UV workspace monorepo，5 个 Python 包通过 namespace package `blade_agent` 共享命名空间：

| 包目录 | 包名 | 职责 |
|--------|------|------|
| `core/` | `blade-agent-core` | 协议定义 + `agent_loop` 纯函数（无上游依赖） |
| `host/` | `blade-agent-host` | 所有具体实现（execution、sessions、llm、skills、tool_host、orchestrator、projections） |
| `tui/` | `blade-agent-tui` | Terminal UI（Textual），依赖 host |
| `server/` | `blade-agent-server` | 传输层 + 投影层（FastAPI + Socket.IO），依赖 host |
| `web/` | — | React 19 前端（pnpm monorepo） |

## 前置条件

- Python >= 3.12 + [UV](https://docs.astral.sh/uv/)
- Node.js >= 20 + pnpm

## 启动顺序

```
1. Casdoor  ──→  2. Skill Registry  ──→  3. Blade Agent 后端  ──→  4. Web 前端
```

后端本身启动时不连接 Skill Registry，但 Agent 运行时需要调用 Registry 的技能搜索/加载接口，因此 Registry 需要先启动。

---

## 第一步：启动统一登录（Casdoor）

两项目联调只启动一套 Casdoor。使用本仓库的 `docker-compose.casdoor.yml` 作为本地统一登录入口，它会同时预置：

- Blade Agent callback: `http://localhost:8020/api/auth/oauth/casdoor/callback`
- Skill Registry callback: `http://localhost:8010/api/auth/oauth/casdoor/callback`
- 默认用户: `admin / blade123`、`user / blade123`

```bash
cd /Users/4paradigm/github/blade-agent

# 首次或地址变化时生成 casdoor/rendered/app.conf 和 init_data.json
CASDOOR_MACHINE_IP=localhost uv run python scripts/render_casdoor_bootstrap.py

# 启动 Casdoor（宿主机 http://localhost:9000）
docker compose -f docker-compose.casdoor.yml up -d
```

如果曾经用旧配置启动过 Casdoor，`init_data.json` 中的 callback 不会自动覆盖已有数据库。需要清空重来时执行：

```bash
docker compose -f docker-compose.casdoor.yml down -v
```

然后重新生成 rendered 文件并启动。

---

## 第二步：启动 Skill Registry

Skill Registry 由两个仓库组成：

- [skill_registry](https://github.com/blade-hq/skill_registry) — 注册服务本身
- [skill_registry_data](https://gitee.com/blade-ai/skill_registry_data) — 技能数据

```bash
git clone https://gitee.com/blade-ai/skill_registry_data.git
git clone https://github.com/blade-hq/skill_registry.git

# 按 skill_registry 仓库的 README 启动，默认监听 localhost:8010
cd skill_registry
uv sync
cp .env.example .env

# 统一登录模式：使用本地模板，指向上一步启动的 Casdoor
OAUTH_CONFIG_YAML_PATH=configs/oauth_config.local.yaml uv run python -m skill_registry
```

验证服务可用：

```bash
curl http://localhost:8010/api/skills/search?q=test
```

---

## 第三步：启动 Blade Agent 后端

```bash
cd /Users/4paradigm/github/blade-agent

# 安装依赖
uv sync

# 配置环境变量
cp .env.example .env
```

编辑 `.env`，至少填写：

```bash
API_KEY=sk-your-key
BASE_URL=https://openrouter.ai/api/v1
MODEL_ID=minimax/minimax-m2.5
SKILL_REGISTRY_URL=http://localhost:8010
OAUTH_CONFIG_YAML_PATH=configs/oauth_config.local.yaml
```

启动后端（必须用 `uv run`，直接用 `uvicorn` 会缺依赖）：

```bash
uv run uvicorn blade_agent.server.app:create_app --factory --reload --port 8020
```

---

## 第四步：启动 Web 前端

```bash
cd web
pnpm install
pnpm dev
```

前端运行在 `http://localhost:5927`，自动将 `/api` 和 `/socket.io` 代理到后端 `localhost:8020`。

---

## 验证

打开 `http://localhost:5927`，使用 `admin / blade123` 或 `user / blade123` 登录，发送消息并确认 Agent 正常响应。随后打开 `http://localhost:6173`（如已启动 Skill Registry 前端），应该复用同一套 Casdoor 登录态。

## 常见问题

| 问题 | 排查方向 |
|------|----------|
| 后端启动报 `ModuleNotFoundError` | 确认使用 `uv run` 启动 |
| 技能搜索无结果 | 检查 `SKILL_REGISTRY_URL` 是否指向已启动的 Registry |
| WebSocket 连不上 | 确认后端在 8020 端口运行 |

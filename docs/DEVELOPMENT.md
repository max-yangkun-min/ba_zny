# 开发环境启动指南

本文档说明如何在本地启动 Blade Agent 全套服务进行开发。

## 包结构

UV workspace monorepo，5 个 Python 包通过 namespace package `blade_agent` 共享命名空间：

| 包目录 | 包名 | 职责 |
|--------|------|------|
| `core/` | `blade-agent-core` | 协议定义 + `agent_loop` 纯函数（无上游依赖） |
| `host/` | `blade-agent-host` | 所有具体实现（execution、sessions、llm、skills、tool_host、orchestrator、projections） |
| `server/` | `blade-agent-server` | 传输层 + 投影层（FastAPI + Socket.IO），依赖 host |
| `web/` | — | React 19 前端（pnpm monorepo） |
| `cli/` | Go module | Blade CLI，供 Blade Agent 智能体在沙盒内调用 |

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

两项目联调只启动一套 Casdoor。**推荐**使用独立仓库 [blade-oauth](https://github.com/blade-hq/blade-oauth)（`./deploy.sh`，默认 `http://localhost:19000`）。它会预置 Blade Agent / Skill Registry 等应用的 OAuth 回调（正则匹配本机端口），并在 `credentials.env` 里导出各应用的 `client_id` / `client_secret`。

- Blade Agent callback（须与 Casdoor 应用配置一致）: `http://localhost:8020/api/auth/oauth/casdoor/callback`
- Skill Registry callback: `http://localhost:8010/api/auth/oauth/casdoor/callback`
- 业务组织 `blade-hq` 预置用户: **`osadmin` / `osadmin123`**（应用登录页使用）
- Casdoor 管理控制台（built-in 组织）: **`admin` / `superadmin123`**（见 blade-oauth README）

```bash
cd /path/to/blade-oauth
cp .env.example .env   # 按需改 CASDOOR_ORIGIN / CASDOOR_PORT
./deploy.sh
```

清空 Casdoor 数据重来：`./deploy.sh reset` 后再 `./deploy.sh`。

> 本仓库仍保留 `docker-compose.casdoor.yml` 与 `scripts/render_casdoor_bootstrap.py` 作为历史/备用路径；新环境请优先跟团队统一走 **blade-oauth**。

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

# 统一登录：oauth_config.local.yaml 中 Casdoor 地址与 blade-oauth 的 CASDOOR_ORIGIN 一致；
# client 凭据与 blade-oauth/credentials.env 中 SKILL_REGISTRY_* 一致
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
BLADE_SERVICE_HUB_URL=http://localhost:8010
BLADE_SERVICE_OAUTH_URL=http://localhost:19000
OAUTH_CONFIG_YAML_PATH=configs/oauth_config.local.yaml
BLADE_AUTH_SESSION_SECRET=change-me-to-a-random-secret
```

`BLADE_SERVICE_OAUTH_URL` 须指向服务端可访问的 OAuth 内部地址；
`configs/oauth_config.local.yaml` 中 **`public_endpoint` / `public_port`** 须与浏览器实际访问地址一致（blade-oauth 默认 **19000** 端口）；**`client_id` / `client_secret`** 须与 `blade-oauth/credentials.env` 里的 **`BLADE_AGENT_*`** 一致（若 reset 后凭据有变，请同步修改 yaml）。

启动后端（必须用 `uv run`，直接用 `uvicorn` 会缺依赖）：

```bash
uv run uvicorn blade_agent.server.app:create_app --factory --port 8020
```

不要使用 `--reload` 启动 Blade Agent 后端。后端运行时会写入 `workspace/` 会话文件；reload 监听到这些文件变化会重启进程，断开 WebSocket，导致发送消息停在中间态。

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

打开 `http://localhost:5927`，使用 **`osadmin` / `osadmin123`**（blade-oauth 预置的 blade-hq 用户）登录，发送消息并确认 Agent 正常响应。随后打开 Skill Registry 前端（如 `http://localhost:6173`），应能复用同一套 Casdoor 登录态。

## 在手机上访问开发环境

手机与开发机连同一 WiFi 即可访问，无需额外配置代理或证书：前端 dev server 已代理 `/api` 和 `/socket.io`，手机访问的是同源地址。

1. 正常启动后端和前端（`./dev.sh`）
2. 查开发机局域网 IPv4：macOS `ifconfig | grep "inet "`，Windows `ipconfig`
3. 手机浏览器打开 `http://<开发机IP>:5927`

常见故障：

| 现象 | 处理 |
|------|------|
| 手机打不开页面 | 防火墙未放行 5927。Windows 首次启动会弹窗，选「专用网络」；macOS 检查「系统设置 → 网络 → 防火墙」 |
| 同一 WiFi 仍连不上 | 公司 WiFi 常开启 AP 隔离（设备间互相不可见）。改用手机开热点、让开发机连上去，再用热点分配的 IP 访问 |
| 剪贴板、摄像头、语音输入不可用 | HTTP 不是安全上下文，浏览器禁用了这些 API。当前移动端功能不依赖它们；后续需要时再配置 HTTPS |

> 此方式仅用于本地开发调试，不作为部署方案。

## 常见问题

| 问题 | 排查方向 |
|------|----------|
| 后端启动报 `ModuleNotFoundError` | 确认使用 `uv run` 启动 |
| 技能搜索无结果 | 检查 `BLADE_SERVICE_HUB_URL` 是否指向已启动的 Blade Hub |
| WebSocket 连不上 | 确认后端在 8020 端口运行 |

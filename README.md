# Blade Agent

模块化 AI Agent 框架，提供 Web 交互界面，基于 LangChain + MCP 协议构建。

## 架构

UV workspace monorepo，3 个 Python 包通过 namespace package `blade_agent` 共享命名空间，外加 1 个前端 pnpm monorepo 和 1 个 Go CLI：

![Blade Agent Architecture](docs/diagrams/blade-arch.svg)

> 架构图源文件：[docs/diagrams/](docs/diagrams/)（使用 [D2](https://d2lang.com) + ELK 布局引擎渲染）

| 模块 | 包名 | 说明 |
|------|------|------|
| `core/` | `blade-agent-core` | 协议定义 + `agent_loop` 纯函数，无上游依赖（~1,363 行） |
| `host/` | `blade-agent-host` | 所有具体实现：Engine 总调度台、execution、sessions、llm、skills、tool_host、orchestrator、projections（~12,846 行） |
| `server/` | `blade-agent-server` | HTTP/WebSocket 传输层，依赖 host。FastAPI + Socket.IO + JWT 认证（~2,107 行） |
| `apps/personal-agent/` | `@agent/personal-agent` | 独立个人助手应用，复用同仓库 SDK；[开发与部署](apps/personal-agent/README.md) |
| `web/` | pnpm monorepo | React 前端（独立于 Python workspace）。`packages/agent-kit` SDK + `apps/web` 主应用 |
| `cli/` | Go module | Blade CLI，**供 Blade Agent 智能体在沙盒内调用**（非面向终端用户或运维）。命令组 `memory` / `session` / `deploy` / `version` |

## 环境要求

- Python >= 3.12
- [UV](https://docs.astral.sh/uv/) (Python 包管理)
- Node.js >= 20 + pnpm (前端)
- Go >= 1.23（启动脚本会编译 CLI 并启动 Go 网关）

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

### AgentKit 集成示例

对外集成示例（npm tgz + Python 脚本 + iframe embed）见 [`examples/README.md`](examples/README.md)。

```bash
pnpm --dir web run examples:pack   # 打包 @blade-hq/agent-kit 到 examples/react-sdk-example/vendor/
pnpm --dir web run examples:dev    # 启动 React SDK 集成示例 (port 5930)
```

### 启动 Web 模式

需要同时运行后端和前端：

```bash
# 后端（Go 网关 :8020 + Python 兜底 :18020）
./start_server.sh

# 前端 (port 5927，自动代理 /api 和 /socket.io 到后端)
cd web && pnpm install && pnpm dev
```

不要使用 reload 启动 Blade Agent 后端。后端运行时会写入 `workspace/` 会话文件；自动重载监听到这些文件变化会重启进程，断开 WebSocket，导致发送消息停在中间态。

### 语音输入（ASR）的 HTTPS 要求

浏览器对 `getUserMedia`（麦克风）强制要求 **secure context**（HTTPS 或 `localhost` / `127.0.0.1`），这是 W3C Secure Contexts 规范，所有主流浏览器都遵守——不是 Chrome 独有的限制。

**会中招的场景**：用局域网 IP 访问 HTTP 部署（`http://192.168.x.x:5927`、`http://内网域名:8020` 等），点麦克风按钮时 console 报 `NotAllowedError: getUserMedia ... only allowed in secure contexts`。

**本地复现（不需要公网服务器）**：

```bash
# 前端绑到所有网卡
cd web && pnpm dev --host
# 浏览器改用 LAN IP 访问，而不是 localhost
# Mac: ipconfig getifaddr en0  → http://<LAN_IP>:5927
```

**公网/生产部署的正解**：上 HTTPS。推荐 Caddy 一把梭（自动 Let's Encrypt）：

```caddy
yourdomain.com {
  reverse_proxy localhost:8020
}
```

内网有域名但无公网出口可以走 Let's Encrypt DNS-01 challenge；完全没有域名只能走 mkcert 自签 + 在每台客户端装根证书。

**临时调试 workaround（仅自用，别给终端用户）**：Chrome 打开 `chrome://flags/#unsafely-treat-insecure-origin-as-secure`，把需要的 origin（如 `http://192.168.1.10:5927`）加进白名单，重启浏览器即可。只对这台 Chrome 生效。

## Docker 镜像

生产环境使用单镜像方案。镜像默认由 PID 1 入口同时管理 nginx 和单个 uvicorn
进程：

- nginx 直接提供页面静态资源，并给哈希资源设置长期缓存
- API、Socket.IO、WebSocket 和应用代理请求转发到仅监听容器回环地址的 uvicorn
- 前端配置文件通过 `/frontend_config/settings.json` 读写
- 任一进程退出时入口会终止另一个进程并退出；容器健康检查经 nginx 请求
  `/api/health`，同时覆盖两个进程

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

`BLADE_AGENT_PORT` 控制 nginx 的容器内监听端口，默认仍为 `8020`。如需覆盖数据目录
位置，可设置 `FRONTEND_CONFIG_DIR`；如需覆盖前端产物目录，可设置
`FRONTEND_DIST_DIR`。显式传入 Docker `command` 时，入口会原样执行该命令而不启动
默认双进程，供集群 nginx、gateway 或独立 uvicorn 容器复用同一镜像。镜像默认探测
`BLADE_AGENT_PORT`；显式命令监听其他端口时必须用
`BLADE_AGENT_HEALTHCHECK_URL` 指定该容器自身的完整探活地址，不能探测同机其他角色。

## 沙盒镜像

`DockerSandboxProvider` 会按 `SANDBOX_IMAGE` 直接使用完整镜像名（含 tag）。
`sandbox_type` 仅用于容器池分组，不再参与镜像名拼接。默认示例：

- `registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox:latest`

仓库内置的沙盒镜像目录：

- `docker/sandbox-images/default`

本地构建：

```bash
# 构建全部沙盒镜像目录
./scripts/build_sandbox_images.sh

# 只构建指定镜像
./scripts/build_sandbox_images.sh default

# 覆盖输出镜像名（含 tag）
SANDBOX_IMAGE=my-sandbox:dev ./scripts/build_sandbox_images.sh default
```

快速验证：

```bash
docker run --rm blade-sandbox:default bash -lc 'echo ok'
docker run --rm blade-sandbox:default python3 -c 'import numpy; print(numpy.__name__)'
docker run --rm blade-sandbox:default python3 -c 'import docx, openpyxl, reportlab, pptx; print("office-ok")'
docker run --rm --network none blade-sandbox:default bash -lc 'cat >/tmp/hello.cpp <<EOF
#include <bits/stdc++.h>
int main(){ std::cout << "cpp-ok\n"; }
EOF
g++ -std=c++17 /tmp/hello.cpp -o /tmp/hello-cpp && /tmp/hello-cpp'
docker run --rm --network none blade-sandbox:default bash -lc 'cargo new --bin /tmp/hello-rust >/dev/null && cd /tmp/hello-rust && cargo run --offline'
```

说明：

- `default`：统一的 Bash / Python / C++ / Rust / 数据分析执行环境
- 默认镜像也应满足 daily `Office文档生成` skill 的依赖与中文字体要求；详细要求可参考 `daily/docs/Office文档生成/sandbox-requirements.md`
- 其中 `docx / xlsx / pptx` 会采用纯 Windows 常见中文字体顺序以提高普通办公电脑上的兼容性，`pdf` 则依赖镜像内可嵌入的 CJK 字体来保证跨机器显示稳定

## 开发

详细的开发环境配置请参考 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。

### 分支与发版

项目使用单主干和按需维护分支：

- 功能和常规修复通过 PR 进入 `main`。
- alpha、beta、正式版都从明确 commit 分别重新构建镜像并发布同版本 SDK。
- alpha、beta 通过 GitHub Pre-release 创建对应 tag，正式版通过 GitHub Release 创建 `vX.Y.Z`。
- 旧版本确需 hotfix 时，LTS 转正后从正式版 tag 创建常驻分支 `release/vYYMM`（如 `release/v2610`），之后只收 fix。
- 主应用镜像不提供 `latest`、`stable`、`beta` 等浮动分发 tag。

完整规则见 [release Skill](.claude/skills/release/SKILL.md)。智能体处理任何发版、版本或 tag 请求时必须使用该 Skill；beta 发布默认按真实序列递增版本号并直接执行，无需用户二次确认；RC、正式版和 LTS fix 正式发布仍须先说明完整 tag 和理由，取得用户明确确认后再执行。

### 测试

```bash
uv run pytest
uv run pytest tests/test_tasks.py              # 单个文件
uv run pytest tests/test_tasks.py::test_name   # 单个用例
```

### Lint

```bash
# Python (ruff)
uv run ruff check core/src/ host/src/ server/src/ tests/

# TypeScript (biome + tsc)
cd web && pnpm lint
cd web && pnpm typecheck
```

### Pre-commit Hook

项目配置了 `.githooks/pre-commit`，对暂存文件自动执行：

- Python: ruff check --fix（自动修复可修复的 lint 问题）
- Python: 原生扩展编译兼容性检查（仅当暂存改动涉及正式镜像保护的源码或构建配置时运行）
- TypeScript: tsc 类型检查

首次安装前端依赖时自动激活（`pnpm install` 会执行 `git config core.hooksPath .githooks`）。手动激活：

```bash
git config core.hooksPath .githooks
```

### 关键约定

- **Namespace packages**: `blade_agent/` 目录下无 `__init__.py`，各模块路径如 `core/src/blade_agent/core/`
- **环境变量**: `.env` 从项目根目录加载
- **Build backend**: Hatchling
- **Solution / ModeSpec**: session 使用 Solution 身份，mode 切换统一写入 `mode_change` 历史事件
- **历史兼容**: 旧 `planning_enter/planning_exit` 与旧 SQLite `entry_type` 数据会在读取/迁移时兼容处理
- **前端代码风格**: Biome (line width 100, double quotes, no semicolons)
- **Python 发布保护**: 正式镜像将 `core/src/`、`host/src/`、`server/src/` 的常规模块编译为原生扩展；按源码路径动态加载的资源由共享构建规则显式保留
- **Git 工作流**: 禁止直接推送 main，必须通过 PR
- **发版规则**: `.claude/skills/release/SKILL.md` 是唯一完整规则和智能体执行入口

## 环境变量

| 变量 | 说明 |
|------|------|
| `API_KEY` | LLM provider API key |
| `BASE_URL` | LLM API 地址 (默认 OpenRouter) |
| `MODEL_ID` | 模型 ID |
| `LLM_REQUEST_TIMEOUT_SECONDS` | 单轮 LLM 流式请求超时，默认 `300` 秒；不等同于上层 Agent 总运行时限 |
| `SSL_VERIFY` | 是否校验 HTTPS 证书，默认 `false` |
| `LANGFUSE_*` | Langfuse 可观测性配置 |
| `HELICONE_API_KEY` | Helicone 可观测性配置 |
| `BLADE_SERVICE_HUB_URL` | Blade Hub 后端内部地址；未配置时相关功能明确不可用 |
| `BLADE_SERVICE_OS_URL` | Blade OS 后端内部地址；未配置时相关功能明确不可用 |
| `BLADE_SERVICE_OAUTH_URL` | 非 mock 模式必需的 OAuth 内部地址 |
| `BLADE_SERVICE_TILE_URL` | 地图图床后端内部地址；浏览器使用 `endpoints.json` 中的 `services.tile` |
| `BLADE_AUTH_*` | blade-auth-client / Casdoor 统一登录配置 |
| `WORKSPACE_PATH` | Session 工作区目录 |
| `SANDBOX_IMAGE` | 完整沙盒镜像名（含 tag） |
| `FRONTEND_DIST_DIR` | 前端构建产物目录 |
| `FRONTEND_CONFIG_DIR` | 前端配置持久化目录 |

本地技能源注入与 `/skills resync` 已退役。删除旧 `BLADE_SKILL_PATHS` 配置，
或保留空值；非空值会明确阻止启动。移除旧 `SKILLS_PATH` 和
`BLADE_SKILL_DOWNLOAD_CACHE` 配置，将自定义技能迁移到 Blade Hub。内置技能、
Hub 获取和已有会话技能快照继续可用；升级不会删除原技能源目录或会话数据。

生产环境还必须把浏览器公开服务地址表挂载到固定路径
`/etc/blade/endpoints.json`。代码不读取旧服务地址变量，也不提供路径覆盖变量；缺少必需
配置时应先修正部署，而不是由 BA 猜测拓扑。

配置 Blade OS 后，用户文件目录只以 `resolve-user` 返回的数字用户 ID 为准；短暂
失败会有限重试，仍不可用时请求明确失败，不会按 OAuth sub/UUID 创建本地兜底目录。
未配置 Blade OS 的本地开发环境仍使用 `workspace/users/`。如果升级后报持久容器
`/root` 挂载漂移，blade-agent 会保留旧容器和目录且拒绝自动重建；请先 drain 所有
旧实例，再由运维人员一次性搬迁遗留 UUID home 并重建容器。该搬迁不属于正常
container ensure 热路径。

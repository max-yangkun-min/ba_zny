# 技术设计：Blade Agent 容器构建与 CI/CD

## 架构概览

采用 **多阶段 + 双 base** 策略：Python 侧用 `backend.base` 固化 `uv sync` 与 tiktoken 等预热；Web 侧用 `web.base` 固化 nginx 运行面；应用镜像在各自 base 上只做增量同步与构建。Pi 原型为独立 Node 链路，不共用上述 base。

```mermaid
flowchart LR
  subgraph root_ctx["构建上下文：仓库根 `.`"]
    BB["backend.base.Dockerfile"]
    BD["Dockerfile\n后端应用"]
  end

  subgraph web_ctx["构建上下文：web/"]
    WB["web.base.Dockerfile"]
    WD["web.Dockerfile"]
  end

  subgraph pi_ctx["构建上下文：pi-prototype/"]
    PD["pi.Dockerfile"]
  end

  BB -->|"预装 uv venv + sync"| BBI["镜像: blade-agent-backend-base"]
  BBI --> BD
  BD --> APP["镜像: 后端应用"]

  WB --> WBI["镜像: blade-agent-web-base"]
  WBI --> WD
  WD --> WEB["镜像: Web 静态 + nginx"]

  PD --> PI["镜像: Pi 原型"]
```

## 镜像与 Dockerfile 对照

| 角色 | Dockerfile | 构建上下文 | 典型 tag（registry 前缀略） |
|------|------------|------------|-----------------------------|
| Backend base | `cicd/backend.base.Dockerfile` | 仓库根 | `blade-agent-backend-base:latest` |
| Web base | `cicd/web.base.Dockerfile` | `web/` | `blade-agent-web-base:latest` |
| 后端应用 | `cicd/Dockerfile` | 仓库根 | 如 `blade-agent:latest` |
| Web 应用 | `cicd/web.Dockerfile` | `web/` | 如 `blade-agent-web:latest` |
| Pi 原型 | `cicd/pi.Dockerfile` | `pi-prototype/` | 如 `blade-agent-pi:latest` |

基础镜像命名空间示例：`registry.cn-beijing.aliyuncs.com/bladeai/...`（以 `cicd/README.md` 为准）。

## Backend base（`backend.base.Dockerfile`）

- **基础镜像**：团队维护的 Python 3.12 slim（如 `python:3.12-slim`）。
- **包管理**：安装 `uv`，复制 `pyproject.toml`、`uv.lock` 及 `core/`、`tui/`、`server/`，执行 `uv sync`（`--no-dev`）。
- **镜像源**：APT/PyPI 可通过国内镜像加速（与 Dockerfile 内注释一致）。
- **预热**：构建末执行 tiktoken `cl100k_base` 编码缓存，减轻运行时首次加载在弱网环境下的失败概率。

## 后端应用（`Dockerfile`）

- **FROM**：`blade-agent-backend-base:latest`（需先构建并推送 base）。
- **增量**：再次 COPY 相同 workspace 片段并 `uv sync`，保证与当前提交一致。
- **默认**：`EXPOSE 8020`，`CMD ["blade-agent"]`；可通过容器命令覆盖为 `blade-tui`、`uvicorn ...` 等。

## Web base（`web.base.Dockerfile`）

- **FROM**：`nginx:alpine`（或团队统一的基础 nginx 镜像）。
- **扩展点**：预留将 `apps/web/public/fonts` 等静态资源拷入 nginx html 目录的注释示例，按需启用。

## Web 应用（`web.Dockerfile`）

- **Builder**：Node 镜像中全局安装 `pnpm`，`COPY . .`（上下文为 `web/`），`pnpm install --frozen-lockfile`、`pnpm build`，产出 `apps/web/dist`。
- **Runtime**：`COPY --from=builder` 到 web base 的 `/usr/share/nginx/html/`，并覆盖 `nginx.docker.conf`。
- **注意**：不在此镜像内实现后端；生产环境由网关将 `/api`、`/socket.io` 等反代到后端服务。

## Pi 原型（`pi.Dockerfile`）

- **独立**：builder 安装原生编译依赖（如 `g++`、`make`）以兼容含 native 模块的 npm 包；runtime 可精简为 `node` + 常用 CLI（如 `fd`、`ripgrep`）。
- **产物**：`dist/`、`builtin_skills/` 等随镜像发布；默认 `CMD` 指向 TUI；若运行 HTTP server，由部署侧改写启动命令（见 `cicd/README.md`）。

## `.dockerignore` 策略

- **仓库根**：后端构建排除 `web/`、`pi-prototype/` 等，减小 context（与 `cicd/README.md` 说明一致）。
- **`web/`、`pi-prototype/`**：各自目录下的 `.dockerignore` 仅影响对应上下文构建。

## CI/CD（火山引擎）设计要点

- **触发与密钥**：绑定代码源、分支、Webhook 等在控制台配置，不写进仓库。
- **Docker 构建步骤**：`dockerfile` 填仓库内相对路径（如 `./cicd/Dockerfile`）；**上下文** 对后端填根目录，对 Web 填 `web/`（或平台等价「子目录上下文」），对 Pi 填 `pi-prototype/`。
- **推送**：tag 与 ACR 目标在流水线或镜像服务中配置。

## 安全考虑

- 不在 Dockerfile 或 README 中提交 registry 密码、云 AK/SK。
- 生产环境 JWT、数据库等仍通过环境变量或密钥注入，与镜像构建分离。
- Web 静态镜像仅暴露 HTTP；HTTPS 与 API 鉴权在边缘网关或上游处理。

## 测试策略

- **本地**：按 `cicd/README.md` 推荐顺序构建并运行容器，验证端口与健康检查（若已配置）。
- **CI**：在流水线中对变更过的 Dockerfile 路径执行构建；可选 `docker run --rm` 冒烟（启动即退出策略由团队定义）。

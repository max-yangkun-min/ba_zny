# 需求文档：Blade Agent 容器构建与 CI/CD

## 简介

为 Blade Agent 仓库提供可重复、可缓存、适合国内镜像与火山引擎等 CI 平台的 Docker 镜像体系：分层 base 镜像加速应用构建，明确各镜像的构建上下文与产物职责，并在文档中约定运行时与网关侧的配合方式。

## 背景

- 仓库为 UV workspace monorepo（Python core / tui / server + 独立 `web/`、`pi-prototype/`）。
- 全量构建上下文过大且易变；通过 **base 镜像预装依赖**、**应用镜像仅增量同步源码**，缩短流水线时间并提高稳定性。
- 生产环境常使用 **阿里云 ACR** 等私有仓库；CI 触发与凭证宜放在平台侧，不在仓库中写死。

## 需求

### 需求 1 - 镜像分层与职责清晰

**用户故事：** 作为维护者，我希望 Python 与 Web 分别有独立的 base 与应用镜像，以便复用缓存并单独演进。

#### 验收标准

1. 当需要预装 UV workspace 依赖时，系统应该提供 **backend base** 镜像（由 `cicd/backend.base.Dockerfile` 构建），打 tag **`blade-agent-backend-base`**（推送至约定 registry 时与 `cicd/README.md` 一致）。
2. 当需要承载 Web 静态资源时，系统应该提供 **web base** 镜像（由 `cicd/web.base.Dockerfile` 构建），打 tag **`blade-agent-web-base`**。
3. 当需要可运行的后端应用镜像时，系统应该提供 **后端应用** 镜像（由 `cicd/Dockerfile` 构建），在 backend base 之上增量 `uv sync` 并包含当前源码。
4. 当需要可运行的 Web 前端静态站点时，系统应该提供 **Web 应用** 镜像（由 `cicd/web.Dockerfile` 构建），在 Node 阶段构建 Vite 产物并置于 web base 的 nginx 中。
5. 当需要独立运行 Pi 原型时，系统应该提供 **Pi 原型** 镜像（由 `cicd/pi.Dockerfile` 构建），构建链路与上述 Python/Web base **解耦**（不依赖 `blade-agent-backend-base` / `blade-agent-web-base`）。

### 需求 2 - 构建上下文与路径正确

**用户故事：** 作为在火山引擎或本地执行 `docker build` 的开发者，我希望文档中的 Dockerfile 路径、构建上下文与仓库实际布局一致，避免因上下文错误导致 COPY 失败或产物错误。

#### 验收标准

1. 当构建 **backend base** 或 **后端应用** 时，构建上下文应该为 **仓库根目录**（`.`）。
2. 当构建 **web base** 或 **Web 应用** 时，构建上下文应该为 **`web/`** 目录（与 monorepo 中 `pnpm` 工程根一致）。
3. 当构建 **Pi 原型** 时，构建上下文应该为 **`pi-prototype/`** 目录。
4. 当 CI 平台支持「子目录作为上下文」时，文档应该明确 Web / Pi 必须使用对应子目录，而不能误用仓库根作为上下文。

### 需求 3 - 构建产物与运行时约定

**用户故事：** 作为部署人员，我希望清楚默认入口、端口与环境变量，以便配置编排与反代。

#### 验收标准

1. 后端应用镜像默认应该暴露 **8020** 端口，默认命令应启动 HTTP 服务（如 `blade-agent`），并支持通过环境变量或命令覆盖（如 `BLADE_AGENT_HOST`、`BLADE_AGENT_PORT`）。
2. Web 镜像内应该仅为 **静态文件**；文档应该说明生产环境下 **API 与 `socket.io` 反代** 需在网关或上层 nginx 配置，而非镜像内唯一职责。
3. Pi 原型镜像文档应该说明默认 **TUI** 入口，以及如何切换为 **HTTP server**（若适用）。

### 需求 4 - 仓库内构建优化

**用户故事：** 作为构建维护者，我希望减少无关文件进入 Docker 构建上下文，以加快传输并避免缓存失效。

#### 验收标准

1. 后端相关构建应该使用仓库根目录 **`.dockerignore`**，并排除 `web/`、`pi-prototype/` 等大目录（与当前实践一致）。
2. `web/`、`pi-prototype/` 目录下若存在 **`.dockerignore`**，应该与各自镜像构建范围一致。

### 需求 5 - CI/CD 集成方式（火山引擎）

**用户故事：** 作为使用火山引擎流水线的团队，我希望在文档中明确触发方式与 Dockerfile 路径，而不在仓库中硬编码密钥。

#### 验收标准

1. 文档应该说明代码源绑定（如 GitHub、`main` 分支、push 触发等）在 **火山控制台** 配置。
2. 文档应该列出各镜像对应的 **dockerfile 相对路径** 与 **构建上下文**，与 multi-agent 的 `build@docker` 习惯对齐时可注明「便于团队统一」。
3. 文档应该说明镜像 tag、推送至 **阿里云 ACR** 等在平台或镜像服务中配置，而非写死在仓库脚本中（除非另有内部规范）。

### 需求 6 - 可选工作流说明

**用户故事：** 作为只使用火山引擎的开发者，我不希望仓库中的 GitHub Actions 与平台能力混淆。

#### 验收标准

1. 当仓库存在 `.github/workflows/` 时，文档应该说明其仅在采用 **GitHub Actions** 时需要；若 **仅使用火山**，可忽略或按需删除，避免混淆。

## 非需求（明确不做）

- **在本文档中固定某一云厂商唯一方案**：除火山引擎作为「推荐示例」外，不排斥其他 CI。
- **在镜像内嵌入生产密钥**：密钥与 registry 登录仍由平台或运维管理。
- **替代应用自身的单元测试/集成测试**：CI 质量门由团队另行约定。

# 实施计划

## 文档与仓库对齐

- [x] 1. 在 `docs/specs/260322-cicd-docker/` 下建立与本需求一致的需求、设计、任务文档（EARS + 架构说明）
  - _需求：1–6_

- [x] 2. 维护 `cicd/README.md` 与 `cicd/*.Dockerfile` 内注释：Dockerfile 文件名、构建上下文、tag 与命令示例保持一致（已与 `web.base.Dockerfile`、`web.Dockerfile`、`pi.Dockerfile` 实际文件名对齐）
  - 若重命名文件，同步更新火山流水线与本文档中的路径
  - _需求：2_

## Base 镜像

- [x] 3. 构建并推送 `blade-agent-backend-base`（`cicd/backend.base.Dockerfile`，上下文：仓库根）
  - 验证 `uv sync` 与 tiktoken 预热无报错
  - _需求：1_

- [x] 4. 构建并推送 `blade-agent-web-base`（`cicd/web.base.Dockerfile`，上下文：`web/`）
  - _需求：1_

## 应用镜像与冒烟

- [x] 5. 在已推送的 backend base 上构建后端应用镜像（`cicd/Dockerfile`，上下文：仓库根）
  - 本地或 CI：`docker run` 验证默认端口与 `blade-agent` 启动
  - _需求：1、3_

- [x] 6. 在已推送的 web base 上构建 Web 镜像（`cicd/web.Dockerfile`，上下文：`web/`）
  - 验证 nginx 提供 `apps/web/dist` 静态资源
  - _需求：1、3_

- [x] 7. 构建 Pi 镜像（`cicd/pi.Dockerfile`，上下文：`pi-prototype/`）
  - 按需验证 TUI 或 HTTP server 启动方式
  - _需求：1、3_

## CI 集成（火山引擎）

- [ ] 8. 在火山控制台配置代码源、分支与触发条件
  - _需求：5_

- [ ] 9. 为后端 / Web / Pi 分别配置 Docker 构建步骤：**Dockerfile 路径** + **构建上下文** 与本文档一致
  - Web、Pi 必须使用子目录上下文，避免相对路径错误
  - _需求：2、5_

- [ ] 10. 配置镜像 tag 与推送至阿里云 ACR（或团队指定 registry）
  - _需求：5_

## CI 集成（GitHub Actions）

- [x] 13. 手动触发流水线：`.github/workflows/manual-ci-and-push.yml`（先 Python/Web/Pi 检查，通过后构建并推送 ACR；凭据见 `cicd/README.md`）
  - 与火山引擎二选一或并行使用均可；路径与上下文与本文档一致
  - _需求：5、6_

## 构建优化

- [ ] 11. 审视根目录与 `web/`、`pi-prototype/` 的 `.dockerignore`，排除无关大目录与密钥文件
  - _需求：4_

## 可选清理

- [ ] 12. 若团队仅使用火山引擎 CI，评估 `.github/workflows/` 是否保留，避免与文档描述冲突
  - 当前已存在 **Manual CI and push ACR**（仅 `workflow_dispatch`）；若仅火山，可删除该 workflow 或保留作备用
  - _需求：6_

# 需求文档

## 简介

随着主应用、Sandbox 与 Casdoor 镜像职责持续增加，现有 GitHub Actions 已出现“单个 workflow 同时覆盖多种生命周期”的问题。需要将 develop、release、sandbox、casdoor 四类镜像拆分为独立流水线，并明确它们各自的触发方式、构建架构、发布目标和更新频率。所有镜像流水线统一复用 `blade-hq/.github` 提供的 reusable workflow，仓库内不再维护未实际使用的本地 `_docker-*` 模板副本。

## 需求

### 需求 1 - 主应用开发构建独立化

**用户故事：** 作为维护者，我希望主应用的开发构建与正式发布彻底分离，以便主线提交能够快速得到可用镜像，而不承担正式发布的复杂流程。

#### 验收标准

1. 当 `main` 分支有主应用相关代码变更时，如果触发 develop 工作流，那么系统应该仅构建主应用开发镜像。
2. 当运行 develop 工作流时，系统应该只构建 `linux/amd64` 镜像。
3. 当运行 develop 工作流时，系统应该只推送到 GHCR，而不推送阿里云镜像仓库。
4. 当查看 develop workflow 配置时，系统应该不再包含 release 专属逻辑，如代码加密、阿里云同步与发布通知。

### 需求 2 - 主应用 Release 流程独立化

**用户故事：** 作为维护者，我希望主应用 Release 使用独立 workflow，以便正式发布链路具备更清晰的约束、权限和通知策略。

#### 验收标准

1. 当推送符合版本规则的 tag 时，系统应该触发独立的主应用 release workflow。
2. 当运行 release workflow 时，系统应该构建 `linux/amd64` 与 `linux/arm64` 双架构镜像。
3. 当 release workflow 构建成功时，系统应该先发布到 GHCR，再同步到阿里云镜像仓库。
4. 当 release workflow 运行时，系统应该保留发布 changelog 与飞书通知能力。

### 需求 3 - Sandbox 镜像低频独立发布与通知

**用户故事：** 作为维护者，我希望 Sandbox 镜像拥有独立的低频发布 workflow，并在正式发布后自动通知，以便仅在沙盒镜像本身变化时才触发重型构建，同时让团队及时感知新的可用镜像。

#### 验收标准

1. 当 `docker/sandbox-images/**` 发生变更时，如果触发 sandbox workflow，那么系统应该只构建 Sandbox 镜像，而不构建主应用镜像。
2. 当 sandbox workflow 运行时，系统应该构建 `linux/amd64` 与 `linux/arm64` 双架构镜像。
3. 当 sandbox workflow 在 `main` 或手动触发下成功时，系统应该推送到阿里云镜像仓库并发送飞书通知。
4. 当 sandbox workflow 在 Pull Request 中运行时，系统应该只验证可构建性，而不推送镜像。

### 需求 4 - Casdoor 镜像产品化交付

**用户故事：** 作为维护者，我希望 Casdoor 也拥有正式的项目镜像，而不是依赖外部基础镜像加运行时挂载，以便它能够被独立发布、验证和回滚。

#### 验收标准

1. 当 `casdoor/**`、Casdoor Dockerfile 或 Casdoor compose 配置发生变更时，系统应该触发独立的 Casdoor workflow。
2. 当 Casdoor workflow 运行时，系统应该构建 `linux/amd64` 与 `linux/arm64` 双架构镜像。
3. 当 Casdoor workflow 在 `main` 或手动触发下成功时，系统应该推送到阿里云镜像仓库。
4. 当查看 Casdoor 本地 compose 配置时，系统应该默认使用项目发布的 Casdoor 镜像，而不是直接依赖外部基础镜像和品牌资源挂载。

### 需求 5 - 公共构建逻辑复用

**用户故事：** 作为维护者，我希望多条镜像流水线共享统一的 Docker 构建模板，以便降低重复配置和后续维护成本。

#### 验收标准

1. 当 develop、release、sandbox、casdoor workflow 需要执行 Docker build/push 或通知时，系统应该通过 `blade-hq/.github` 提供的可复用 workflow 承接公共逻辑。
2. 当需要调整 buildx、cache、registry 登录等通用行为时，系统应该能够在 `blade-hq/.github` 一处修改并被各条镜像流水线复用。
3. 当阅读仓库中的 workflow 配置时，系统应该能清晰分辨“生命周期编排”与“上游可复用模板”的职责边界。
4. 当本次重构完成时，仓库内不应再保留未实际使用的本地 `_docker-build-publish.yml` 与 `_docker-mirror.yml` 副本。

### 需求 6 - 关联脚本与配置一致性

**用户故事：** 作为维护者，我希望相关脚本与部署配置随 workflow 拆分同步更新，以便发布链路不会引用旧文件名或过时镜像。

#### 验收标准

1. 当 release changelog 脚本查询历史成功发布时，系统应该查询新的 release workflow 名称。
2. 当本地查看 Casdoor compose 配置时，系统应该与新的 Casdoor 镜像发布策略保持一致。
3. 当本次重构完成时，系统应该删除或替换旧的 workflow 文件，避免同类职责并存。

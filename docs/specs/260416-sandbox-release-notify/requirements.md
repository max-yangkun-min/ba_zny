# 需求文档

## 简介

当前 `sandbox-image.yml` 只负责构建 sandbox 镜像，没有将 `main` 与 `workflow_dispatch(main)` 下的成功构建视为一次正式发布，也没有在成功或失败后通知团队。与此同时，仓库内还残留了未实际使用的本地 `_docker-*` reusable workflow 副本，容易造成维护分叉。

本次需求将 sandbox 镜像发布补齐为一条完整的发布链路：PR 继续只验证可构建性；`main` 和手动触发会直接推送到阿里云，并发送飞书通知；仓库内统一只保留对 `blade-hq/.github` reusable workflow 的引用。

## 需求

### 需求 1 - Sandbox 正式发布触发

**用户故事：** 作为维护者，我希望 sandbox 镜像与发布链路的改动在主线上自动触发正式发布，以便团队始终能拿到最新的 sandbox 可用镜像。

#### 验收标准

1. 当 `docker/sandbox-images/**` 发生变更时，如果推送到 `main`，那么系统应该触发 `sandbox-image.yml` 并执行正式发布流程。
2. 当 `.github/workflows/sandbox-image.yml` 发生变更时，如果推送到 `main`，那么系统应该触发 `sandbox-image.yml` 并执行正式发布流程。
3. 当通过 `workflow_dispatch` 手动触发 `sandbox-image.yml` 时，如果当前分支不是 `main`，那么系统应该拒绝执行正式发布。
4. 当通过 `workflow_dispatch` 手动触发 `sandbox-image.yml` 且分支为 `main` 时，那么系统应该支持按 `type` 选择单个或全部 sandbox 类型进行发布。

### 需求 2 - 发布产物与分发渠道

**用户故事：** 作为维护者，我希望 sandbox 镜像只发布到阿里云，以便分发路径清晰、默认消费源唯一。

#### 验收标准

1. 当 `sandbox-image.yml` 在 `main` 或 `workflow_dispatch(main)` 下运行成功时，那么系统应该将镜像推送到 `registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox`。
2. 当发布某个 sandbox 类型时，那么系统应该同时生成 `{type}-{github_run_number}` 与 `{type}-latest` 两个 tag。
3. 当 `sandbox-image.yml` 在 Pull Request 中运行时，那么系统应该只执行构建验证，而不推送阿里云镜像。
4. 当阅读仓库内 sandbox 发布说明时，系统应该明确阿里云是唯一正式发布源，而不是 GHCR。

### 需求 3 - 发布通知

**用户故事：** 作为维护者，我希望 sandbox 发布结束后自动发送飞书通知，以便团队及时知道新镜像是否可用。

#### 验收标准

1. 当 `sandbox-image.yml` 在 `main` 或 `workflow_dispatch(main)` 下发布成功时，那么系统应该发送飞书成功通知。
2. 当 `sandbox-image.yml` 在 `main` 或 `workflow_dispatch(main)` 下发布失败时，那么系统应该发送飞书失败通知。
3. 当 `sandbox-image.yml` 被取消时，那么系统应该发送飞书取消通知。
4. 当通知发送时，消息内容应该至少包含触发人、触发时间、发布类型列表和阿里云镜像标签。
5. 当 `sandbox-image.yml` 在 Pull Request 中运行时，那么系统不应该发送飞书通知。

### 需求 4 - 可复用模板单一来源

**用户故事：** 作为维护者，我希望本仓库只引用 `blade-hq/.github` 的 reusable workflow，以便避免本地模板副本和上游模板长期分叉。

#### 验收标准

1. 当 `sandbox-image.yml` 执行 Docker build/push 时，那么系统应该复用 `blade-hq/.github` 提供的 `docker-build-publish.yml`。
2. 当 `sandbox-image.yml` 执行飞书通知时，那么系统应该复用 `blade-hq/.github` 提供的 `feishu-release-notify.yml`。
3. 当本次改造完成时，那么仓库内不应该再保留未实际使用的 `.github/workflows/_docker-build-publish.yml` 与 `.github/workflows/_docker-mirror.yml`。
4. 当查看 `casdoor-image.yml` 的触发条件时，那么系统不应该再监听已删除的本地 `_docker-*` workflow 文件。

### 需求 5 - 上游模板优化跟进

**用户故事：** 作为维护者，我希望对 `blade-hq/.github` 的可复用模板缺口进行跟进，以便后续减少下游仓库分叉。

#### 验收标准

1. 当本次改造完成时，那么系统应该向 `blade-hq/.github` 创建一条 issue，记录 reusable workflow 的优化建议。
2. 当 issue 创建时，那么标题应该为 `feat: 补强 reusable docker/notify workflows，减少下游仓库分叉`。
3. 当 issue 描述优化建议时，那么系统应该包含 `feishu-release-notify.yml` 的 `event_key` 与 `run_url` 使用问题，以及 `docker-build-publish.yml` 的 cache 与 outputs 建议。

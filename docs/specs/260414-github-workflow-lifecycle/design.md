# 技术设计文档

## 架构概览

本次重构采用“按生命周期拆分 + 公共构建模板复用”的 CI/CD 结构。主应用 develop、主应用 release、Sandbox、Casdoor 分别拥有独立 workflow；公共 Docker build/push 与通知行为通过 `blade-hq/.github` 提供的 reusable workflow 统一封装。

```mermaid
flowchart TD
  CI["ci.yml\nPR 质量门禁"]
  DEV["app-image-develop.yml\nmain 高频开发构建"]
  REL["app-image-release.yml\nTag 触发正式发布"]
  SANDBOX["sandbox-image.yml\n低频沙盒镜像发布"]
  CASDOOR["casdoor-image.yml\n低频 Casdoor 镜像发布"]
  REUSE["blade-hq/.github\nreusable workflows"]

  DEV --> REUSE
  REL --> REUSE
  SANDBOX --> REUSE
  CASDOOR --> REUSE
```

## 关键设计决策

| 决策 | 方案 | 原因 |
|------|------|------|
| 主应用 develop 与 release | 拆成两个独立 workflow | 触发方式、架构、推送目标、附加步骤完全不同 |
| Sandbox 交付 | 保持独立 workflow | 低频、重型、与主应用代码生命周期不同 |
| Casdoor 交付 | 新增项目内 Dockerfile + 独立 workflow | 让 Casdoor 成为正式项目镜像，而非运行时拼装 |
| 公共构建逻辑 | 复用 `blade-hq/.github` | 避免仓库内维护本地 `_docker-*` 模板副本 |
| Sandbox 发布语义 | 主线/手动触发即正式发布并通知 | 让 sandbox 更新具备明确的“可用镜像已更新”反馈 |
| Release 通知 | 主应用 release 与 sandbox 发布均保留通知 | develop 构建不承担正式发布语义 |

## Workflow 设计

### 1. `app-image-develop.yml`

- 触发：
  - `push` 到 `main`
  - `workflow_dispatch`
- 变更范围：
  - 主应用代码、单镜像 Dockerfile、前后端依赖文件、可复用构建模板
- 构建策略：
  - `linux/amd64`
  - `ENCRYPT=false`
  - 只推送 GHCR
- 标签：
  - `main-<run_number>`
  - `sha-<shortsha>`

### 2. `app-image-release.yml`

- 触发：
  - 版本 tag push（`v*`）
- 构建策略：
  - `linux/amd64,linux/arm64`
  - `ENCRYPT=true`
  - 先推 GHCR，再用 `skopeo copy --all` 同步到阿里云
- 标签：
  - `vX.Y.Z`
  - `latest`
  - `sha-<shortsha>`
- 附加动作：
  - 读取 `cicd/release_changelog.sh`
  - 飞书通知

### 3. `sandbox-image.yml`

- 触发：
  - `push` 到 `main` 且 `docker/sandbox-images/**` 有变更
  - `pull_request` 且 `docker/sandbox-images/**` 有变更
  - `workflow_dispatch`
- 构建策略：
  - `linux/amd64,linux/arm64`
  - PR 只 build，不 push
  - `main` / 手动触发时直接推送阿里云
- 标签：
  - `<type>-<run_number>`
  - `<type>-latest`
- 附加动作：
  - `main` / 手动触发下发送飞书通知
  - 正式分发源仅保留阿里云，不再为 sandbox 保留 GHCR 正式发布路径

### 4. `casdoor-image.yml`

- 触发：
  - `push` 到 `main` 且 `casdoor/**`、`docker/casdoor/**` 或 `docker-compose.casdoor.yml` 有变更
  - `pull_request` 触发 build-only
  - `workflow_dispatch`
- 构建策略：
  - `linux/amd64,linux/arm64`
  - 基础镜像使用固定 digest 的 `ghcr.io/blade-hq/casdoor-offline`
  - 将品牌资源与默认配置在构建期 bake 进镜像
  - 发布目标为阿里云
- 标签：
  - `casdoor-<run_number>`
  - `latest`

## Casdoor 镜像设计

### 构建入口

新增 `docker/casdoor/Dockerfile`：

```dockerfile
ARG CASDOOR_BASE_IMAGE=ghcr.io/blade-hq/casdoor-offline@sha256:...
FROM ${CASDOOR_BASE_IMAGE}

COPY casdoor/brand /web/build/brand
COPY casdoor/brand/index.html /web/build/index.html
COPY casdoor/brand/img/casdoor-logo_1185x256.png /web/build/img/casdoor-logo_1185x256.png
...
```

### 设计原因

- 现有 `docker-compose.casdoor.yml` 依赖外部镜像 + 多个 bind mount，耦合度高，不利于发布和回滚。
- 将品牌资源在构建期打包进镜像后：
  - workflow 可以直接验证镜像可构建性
  - 阿里云可以持有完整交付物
  - 本地 compose 可以显著简化

### 约束

- `casdoor/brand/index.html` 中硬编码的 bundle 文件名与基础镜像版本绑定。
- 升级 Casdoor 基础镜像时，需要重新生成 `brand/index.html` 并同步更新 Dockerfile 中的基础 digest。

## Reusable Workflow 设计

### `blade-hq/.github/.github/workflows/docker-build-publish.yml`

职责：

- checkout
- 按需启用 QEMU
- setup buildx
- registry 登录
- `docker/build-push-action`

输入参数：

| 参数 | 说明 |
|------|------|
| `runner` | 执行构建的 runner |
| `context` | Docker context |
| `file` | Dockerfile 路径 |
| `registry` | 登录目标 registry |
| `registry_username` | 登录用户名 |
| `tags` | 多行完整 tag |
| `platforms` | 目标平台 |
| `push` | 是否推送 |
| `build_args` | build args |

### `blade-hq/.github/.github/workflows/feishu-release-notify.yml`

职责：

- 统一发送飞书发布通知
- 由调用侧传入标题、状态、摘要、详情和按钮参数

## 关联文件调整

| 文件 | 调整 |
|------|------|
| `cicd/release_changelog.sh` | 查询对象从旧 `image-build.yml` 改为新 release workflow |
| `docker-compose.casdoor.yml` | 改用项目发布的 `blade-casdoor` 镜像，移除品牌资源挂载 |
| 仓库内本地 reusable workflow 副本 | 删除未使用的 `_docker-build-publish.yml` 与 `_docker-mirror.yml`，统一改为引用 `blade-hq/.github` |

## 测试策略

### 本地验证

1. 运行 `actionlint` 校验 workflow 语法
2. 运行 `docker buildx build --platform linux/amd64 -f docker/casdoor/Dockerfile .`
3. 检查 `docker-compose.casdoor.yml` 是否只保留必要挂载
4. 校验 `cicd/release_changelog.sh` 的 workflow 名已更新

### CI 验证

- `sandbox-image.yml` 在 PR 中执行 build-only
- `casdoor-image.yml` 在 PR 中执行 build-only
- `app-image-develop.yml` 仅在 `main` 触发
- `app-image-release.yml` 仅在 tag 触发

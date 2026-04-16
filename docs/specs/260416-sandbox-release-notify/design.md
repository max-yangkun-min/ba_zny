# 技术设计文档

## 架构概览

本次改造将 `sandbox-image.yml` 从“低频构建工作流”升级为“低频正式发布工作流”。PR 继续只做 build-only 校验；`main` 与 `workflow_dispatch(main)` 则直接发布到阿里云，并通过飞书通知发布结果。

公共能力不在仓库内复制实现，而是统一复用 `blade-hq/.github` 的 reusable workflow：

```mermaid
flowchart TD
  PR["pull_request\nbuild only"]
  MAIN["push main / workflow_dispatch(main)\n正式发布"]
  DISCOVER["sandbox-image.yml\ndiscover 类型"]
  BUILD["docker-build-publish.yml@blade-hq/.github\n构建并推送阿里云"]
  NOTIFY_PREP["prepare-notify\n渲染通知载荷"]
  FEISHU["feishu-release-notify.yml@blade-hq/.github\n发送飞书"]

  PR --> DISCOVER
  MAIN --> DISCOVER
  DISCOVER --> BUILD
  BUILD --> NOTIFY_PREP
  NOTIFY_PREP --> FEISHU
```

## 技术选型与关键决策

| 决策 | 方案 | 原因 |
|------|------|------|
| 正式发布目标 | 只保留阿里云 | 与当前默认 `SANDBOX_IMAGE` 消费路径一致，减少双仓分发复杂度 |
| 构建模板 | 直接复用 `blade-hq/.github/.github/workflows/docker-build-publish.yml@main` | 避免本仓库维护本地 `_docker-*` 副本 |
| 通知模板 | 直接复用 `blade-hq/.github/.github/workflows/feishu-release-notify.yml@main` | 与主应用 develop/release 通知风格保持一致 |
| 发布判定 | `push main` 与 `workflow_dispatch(main)` 视为正式发布 | 符合“sandbox 任一发布链路改动即发布”的业务预期 |
| PR 行为 | 仅 build，不 push，不通知 | 保留低成本可构建性验证 |

## Workflow 设计

### 1. `discover`

职责：

- 校验 `workflow_dispatch` 只能在 `main` 执行
- 按 `workflow_dispatch.inputs.type` 发现需要构建的 sandbox 类型
- 输出：
  - `types`：JSON 数组
  - `aliyun_image`：`registry.cn-beijing.aliyuncs.com/bladeai/blade-sandbox`

### 2. `build-aliyun`

职责：

- 基于 `types` 做 matrix 构建
- 复用上游 `docker-build-publish.yml`
- PR 下仅构建 `linux/amd64`
- `main` / 手动触发下构建 `linux/amd64,linux/arm64` 并推送阿里云

关键参数：

| 参数 | 值 |
|------|----|
| `registry` | `registry.cn-beijing.aliyuncs.com` |
| `registry_username` | `${{ secrets.ALIYUN_REGISTRY_USERNAME }}` |
| `registry_password` | `${{ secrets.ALIYUN_REGISTRY_PASSWORD }}` |
| `tags` | `${type}-${run_number}` 与 `${type}-latest` |
| `push` | `github.event_name != 'pull_request' && github.ref_name == 'main'` |

### 3. `prepare-notify`

职责：

- 仅在非 PR 场景执行
- 根据 `needs.build-aliyun.result` 生成通知状态：
  - `sandbox_release_succeeded`
  - `sandbox_release_failed`
  - `workflow_cancelled`
- 渲染用户可读文案：
  - `status_text`
  - `color`
  - `summary`
  - `details`

`details` 至少包含：

- 提交短 SHA
- 触发人
- 触发时间（`Asia/Shanghai`）
- 发布类型列表
- 阿里云版本标签
- 阿里云稳定标签

### 4. `notify`

职责：

- 仅在非 PR 场景执行
- 复用上游 `feishu-release-notify.yml`
- 标题固定为 `【持续交付】blade-sandbox`
- 由于上游模板尚未默认渲染 `run_url`，当前调用侧显式传入“查看流水线”按钮

## 文档与配置调整

### 删除本地 reusable workflow 副本

删除以下文件：

- `.github/workflows/_docker-build-publish.yml`
- `.github/workflows/_docker-mirror.yml`

原因：

- 当前仓库内 workflow 已全部直接引用 `blade-hq/.github`
- 继续保留本地副本只会制造“看起来可用、实际上未被引用”的维护噪音
- 后续如需增强公共模板，应在 `blade-hq/.github` 统一演进

### 关联文档修正

- `260414-github-workflow-lifecycle` 中：
  - 公共模板来源改为 `blade-hq/.github`
  - sandbox 描述改为“阿里云正式发布 + 飞书通知”
  - 删除 sandbox 使用 GHCR 和本地 `_docker-*` 模板的旧表述

## 测试策略

### 静态验证

1. 运行 `actionlint` 校验 workflow 语法
2. 搜索 `_docker-build-publish.yml` / `_docker-mirror.yml`，确认仓库中无残留业务引用
3. 检查 `casdoor-image.yml` 已移除对本地 `_docker-*` 的 `paths` 监听

### 场景验证

1. PR 修改 `docker/sandbox-images/default/Dockerfile`
   - 触发 `sandbox-image.yml`
   - 只 build，不 push，不通知
2. `main` 合并相同改动
   - 推送 `default-${run_number}` 与 `default-latest` 到阿里云
   - 发送飞书成功通知
3. `workflow_dispatch(type=default)` on `main`
   - 仅发布 `default`
   - 发送飞书通知
4. `workflow_dispatch(type=all)` on `main`
   - 发布全部发现的 sandbox 类型
   - 飞书详情列出全部类型和镜像标签

## 安全与约束

- 不新增 secrets，继续复用：
  - `ALIYUN_REGISTRY_USERNAME`
  - `ALIYUN_REGISTRY_PASSWORD`
  - `FEISHU_WEBHOOK`
- 不创建 GitHub Release；本次“发布”仅表示正式推送到阿里云并发送飞书通知
- 不修改运行时默认 sandbox 镜像配置；消费侧继续使用 `default-latest`

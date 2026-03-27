# 技术设计文档

## 架构概览

本次改动不调整现有单镜像流水线结构，只在 `build-and-publish` job 中恢复阿里云 ACR 登录与双 registry 推送，并在构建前增加凭据存在性校验。

```mermaid
flowchart LR
  A["validate-python"] --> C["build-and-publish"]
  B["validate-web"] --> C
  C --> D["notify"]

  subgraph publish["build-and-publish"]
    P1["Prepare image metadata"]
    P2["Validate ACR secrets"]
    P3["Login GHCR"]
    P4["Login Aliyun ACR"]
    P5["Buildx build + push\nGHCR + ACR"]
    P1 --> P2 --> P3 --> P4 --> P5
  end
```

## 关键设计决策

| 决策 | 方案 | 原因 |
|------|------|------|
| 推送方式 | 继续采用方案 A，在同一 job 内双推 | 复用现有 Buildx 配置，改动最小 |
| 凭据管理 | GitHub Secrets 注入 | 避免明文进入仓库，降低轮换成本 |
| 失败时机 | 构建前做 secrets 存在性检查 | 让失败原因更聚焦，不浪费构建时间 |
| 通知处理 | 保留现有飞书通知并补充 ACR 信息 | 不改变发布观察入口 |

## Workflow 设计

### 1. 新增/恢复环境变量

在 workflow 顶层 `env` 中声明：

- `ALIYUN_REGISTRY=registry.cn-beijing.aliyuncs.com`
- `ALIYUN_NAMESPACE=bladeai`

镜像全路径统一为：

- GHCR: `ghcr.io/<owner>/blade-agent`
- ACR: `registry.cn-beijing.aliyuncs.com/bladeai/blade-agent`

### 2. 元数据准备

沿用当前 tag 逻辑：

- 业务 tag：`${sanitized_branch}-${github.run_number}`
- `latest`：仅在 `main` 分支发布

`Prepare image metadata` 额外输出 `aliyun_image`，供后续登录、推送与通知复用。

### 3. 凭据校验与登录

新增前置 shell step，检查以下 Secrets：

- `ALIYUN_REGISTRY_USERNAME`
- `ALIYUN_REGISTRY_PASSWORD`

若任一缺失，则直接 `exit 1` 并输出明确报错。

随后使用 `docker/login-action@v3` 登录阿里云 registry。

### 4. 双推策略

继续使用 `docker/build-push-action@v6` 一次构建，多 tag 推送：

- `ghcr.io/<owner>/blade-agent:<branch-run>`
- `registry.cn-beijing.aliyuncs.com/bladeai/blade-agent:<branch-run>`
- `latest` 标签仅在 `main` 分支写入两个 registry

这样可以保持两个仓库 tag 语义一致，且不引入额外 pull/tag/push 往返。

## 测试策略

### 静态验证

1. 检查 workflow YAML 结构与表达式是否可读、无明显拼写错误。
2. 检查 `Prepare image metadata` 输出是否被后续步骤一致引用。
3. 检查通知步骤是否仍可在 `if: always()` 下运行。

### 平台验证

1. 在 GitHub 仓库配置 `ALIYUN_REGISTRY_USERNAME` 与 `ALIYUN_REGISTRY_PASSWORD`。
2. 手动触发一次 `workflow_dispatch`。
3. 确认 GHCR 与 ACR 均出现相同业务 tag。
4. 若在 `main` 分支触发，确认两个 registry 的 `latest` 同步更新。

## 安全考虑

- 不在仓库中提交任何 ACR 明文凭据。
- workflow 中只消费 GitHub Secrets，不做日志回显。
- 前置校验仅判断是否为空，不打印敏感值。

# 技术设计

## 架构概览

```mermaid
sequenceDiagram
    participant AM as AgentManager
    participant Ext as HeliconeExtension
    participant Model as model对象
    participant SDK as pi-mono SDK
    participant H as Helicone Proxy
    participant OR as OpenRouter

    AM->>Model: 修改 baseUrl + headers（初始化）
    AM->>Ext: 创建 extension（传入 model 引用）

    loop 每次 LLM 请求
        SDK->>Model: 读取 headers & baseUrl
        SDK->>SDK: createClient(model) → OpenAI({defaultHeaders: ...model.headers})
        SDK->>SDK: buildParams(model)
        SDK->>Ext: onPayload(params, model) → before_provider_request
        Ext->>Model: 更新 model.headers（session path 为下次请求准备）
        SDK->>H: POST /chat/completions（带 Helicone headers）
        H->>OR: 转发请求
        OR-->>H: 响应
        H-->>SDK: 响应
    end
```

## 核心设计

### 1. Model 对象修改策略

`getModel()` 返回 registry 中的共享引用。我们在 `AgentManager` 初始化时 **clone** 一份 model 对象，修改 clone 的 `baseUrl` 和 `headers`，避免污染全局 registry。

```typescript
// 在 AgentManager 构造函数中
const originalModel = getModel("openrouter", modelId)
this.model = {
  ...originalModel,
  baseUrl: "https://openrouter.helicone.ai/api/v1",
  headers: {
    ...originalModel.headers,
    "Helicone-Auth": `Bearer ${heliconeApiKey}`,
    "Helicone-Session-Id": this.sessionId,
    "Helicone-Session-Name": this.sessionId,
    "Helicone-Session-Path": "/init", // 初始值
  },
}
```

### 2. Helicone Extension

创建 `helicone.ts` 替代 `langfuse.ts`，通过 extension 事件追踪 turn 计数并更新 session path。

**关键时序**：由于 `before_provider_request` 在 client 创建之后触发，headers 修改对当前请求无效，只对下一次请求生效。解决方案：

- **初始化时**设置正确的第一个 path（`/interact-0:{label}/agent:{id}/turn-0`）
- **每次 `before_provider_request`** 时为下一次请求更新 path
- 这意味着第 N 次请求使用的 path 是在第 N-1 次请求结束后设置的

由于 agent 的 turn 是顺序执行的，这个 off-by-one 实际上不影响：我们在 `turn_start` 时更新 path，在 `before_provider_request` 时 path 已经是当前 turn 的值。

实际上更精确的方案：直接在 `turn_start` 和 `context` 事件中更新 `model.headers`，因为这些事件在 provider request 之前触发。

### 3. Session Path 结构

沿用 Python core 的模式：

```
/interact-{n}:{label}                          # 交互级别
  /agent:root                                  # 根智能体
    /turn-0                                    # 第 0 轮
    /turn-1                                    # 第 1 轮
  /agent:01_价值主张_3eac                       # 子智能体
    /turn-0
    /turn-1
```

- `{n}`: 交互计数器（每次 `createRootAgent` 递增）
- `{label}`: 用户消息前 30 字符（去除换行）
- agent ID 直接作为路径段
- turn 计数器在每个 agent 内部独立

### 4. 需要修改的文件

| 文件 | 变更 |
|------|------|
| `langfuse.ts` | **删除** |
| `helicone.ts` | **新建** — Helicone extension + path 管理 |
| `agent-manager.ts` | 移除 Langfuse 引用，添加 Helicone 集成 |
| `index.ts` | 更新 model 加载逻辑，支持 Helicone 代理 URL |
| `types.ts` | 移除 `langfuseTraceId`，添加 `heliconeSessionId` |
| `package.json` | 移除 `langfuse` 依赖 |
| `.env` | 添加 `HELICONE_API_KEY`，移除 Langfuse 相关变量 |

### 5. 降级策略

当 `HELICONE_API_KEY` 未配置时：
- 不修改 model 的 `baseUrl`（保持原始 OpenRouter URL）
- 不添加 Helicone headers
- 不创建 Helicone extension
- 功能完全正常，只是没有可观测性

## 测试策略

- 单元测试：验证 path 构建逻辑
- 集成测试：用 Claude Haiku 发送小 prompt，验证 Helicone 控制台中的 session tree 结构

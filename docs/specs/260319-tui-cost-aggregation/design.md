# 技术设计

## 架构概览

```mermaid
graph LR
  A["/cost 命令"] --> B["AgentManager.getAggregatedStats()"]
  B --> C["root agent session.getSessionStats()"]
  B --> D["child agent 1 session.getSessionStats()"]
  B --> E["child agent N session.getSessionStats()"]
  C --> F["汇总 & 格式化输出"]
  D --> F
  E --> F
```

核心思路：`AgentManager` 已持有所有 agent 的 `AgentRecord`（含 `session: AgentSession`），每个 session 都有 `getSessionStats()` 方法。我们只需遍历所有 agent，汇总 stats 即可。

## 需要修改的文件

| 文件 | 修改内容 |
|------|---------|
| `pi-prototype/src/pi-shim.ts` | 新增导出 `SessionStats` 类型 |
| `pi-prototype/src/types.ts` | 新增 `AgentStats` 和 `AggregatedStats` 接口 |
| `pi-prototype/src/agent-manager.ts` | 新增 `getAggregatedStats()` 方法 |
| `pi-prototype/src/index.ts` | 注册 `/cost` TUI 命令 |

## 详细设计

### 1. pi-shim.ts

新增类型导出：

```typescript
export type { SessionStats } from "@mariozechner/pi-coding-agent"
```

### 2. types.ts

新增两个接口：

```typescript
export interface AgentStats {
  id: string
  status: AgentStatus
  tokens: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    total: number
  }
  cost: number
}

export interface AggregatedStats {
  agents: AgentStats[]
  totals: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    totalTokens: number
    cost: number
  }
}
```

### 3. AgentManager.getAggregatedStats()

在 `AgentManager` 类上新增公开方法：

```typescript
getAggregatedStats(): AggregatedStats
```

实现逻辑：
- 遍历 `this.#agents`，对每个 agent 调用 `agent.session.getSessionStats()`
- 提取 tokens 和 cost 到 `AgentStats`，同时累加到 totals
- 排序：root 在前，其余按 id 字母序
- 返回 per-agent 明细 + 汇总

### 4. /cost 命令

在 `createRuntimeCommandsExtension` 中注册：

```
/cost → 显示汇总费用和 per-agent 明细
```

输出格式示例：

```
# Cost

## 汇总
- Input: 12,345
- Output: 6,789
- Cache Read: 1,000
- Total Tokens: 20,134
- Cost: $0.1234

## 明细
- root [completed] input=8,000 output=4,000 cost=$0.0800
- 01_fetch [completed] input=2,345 output=1,789 cr=500 cost=$0.0234
- 02_write [completed] input=2,000 output=1,000 cw=500 cost=$0.0200
```

说明：
- 汇总区域仅在 cache 值 >0 时显示 Cache Read / Cache Write
- 明细行仅在 cache 值 >0 时显示 `cr=` / `cw=`
- 仅有 1 个 agent 时不显示明细区域

## 测试策略

- 手动测试：在 TUI 中启动多智能体任务，执行 `/cost` 检查输出是否包含所有 agent
- 无需自动化测试：功能依赖 pi-coding-agent 的 `getSessionStats()` 可靠性，本身逻辑简单（纯累加）

## 安全考虑

无安全风险——纯读取内存中已有数据，不涉及外部 IO。

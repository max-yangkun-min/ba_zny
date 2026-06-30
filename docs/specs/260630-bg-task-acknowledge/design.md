# 技术设计

## 范围

纯前端，改 2 个文件，零后端改动：

- `web/packages/agent-kit/src/react/stores/background-store.ts`：加一个会话级「已确认 id 集合」与 `dismissTask` action。
- `web/packages/agent-kit/src/react/components/chat/BackgroundTasksPill.tsx`：按已确认集合过滤列表与计数；失败卡片加「确认」按钮。

## 设计

### 1. background-store 增加 dismissed 切片

```ts
interface BackgroundState extends ClientAwareState {
  // ...现有字段
  dismissedTaskIds: Record<string, string[]>            // sessionId -> 已确认 taskId 列表
  dismissTask: (sessionId: string, taskId: string) => void
}
```

action：

```ts
dismissTask: (sessionId, taskId) =>
  set((state) => {
    const existing = state.dismissedTaskIds[sessionId] ?? []
    if (existing.includes(taskId)) return state
    return {
      dismissedTaskIds: { ...state.dismissedTaskIds, [sessionId]: [...existing, taskId] },
    }
  }),
```

存于 Zustand 内存，跨下拉开合与轮询刷新保留（轮询只覆盖 `tasks`，不动 `dismissedTaskIds`）；整页刷新后清空——符合最小化取舍。

### 2. BackgroundTasksPill 过滤与按钮

- 模块常量：`const FAILED_STATES = new Set(["failed", "timeout", "lost"])`、稳定空数组 `const EMPTY_IDS: string[] = []`。
- 原子 selector（遵循 Zustand 禁返回新对象的约定）：

```ts
const dismissed = useBackgroundStore((s) => s.dismissedTaskIds[sessionId] ?? EMPTY_IDS)
const dismissTask = useBackgroundStore((s) => s.dismissTask)
```

- 派生可见列表（`useMemo` 内联）：`const visibleTasks = tasks.filter((t) => !dismissed.includes(t.id))`。
- 用 `visibleTasks` 替换原先所有用 `tasks` 的展示点：
  - 空判定：`if (visibleTasks.length === 0) return null`（需求 1.4）。
  - 计数：`runningCount` 与 `后台任务 {visibleTasks.length}` 均基于 `visibleTasks`（需求 1.2）。
  - 下拉列表：`visibleTasks.map(...)`。
- 卡片操作区，「停止」与「确认」互斥：

```tsx
{task.status === "running" ? (
  <button onClick={() => requestStopTask(task)} ...>停止</button>
) : FAILED_STATES.has(task.status) ? (
  <button
    type="button"
    onClick={() => dismissTask(sessionId, task.id)}
    className="inline-flex h-6 items-center gap-1 rounded-md border border-[hsl(var(--border))] px-2 text-[11px] hover:bg-[hsl(var(--accent))]"
  >
    <Check size={11} />
    确认
  </button>
) : null}
```

`Check` 从 `lucide-react` 引入；用中性边框色，区别于「停止」的 rose 危险色（需求 1.1/1.3）。`dismissTask` 直接改 store，无网络/socket 调用（需求 1.5）。

## 测试

- 手动：构造若干失败任务，点「确认」后该卡片立即消失、`后台任务 N` 减 1；全部确认后徽标隐藏；运行中任务仍只显示「停止」。
- 可选前端单测：`dismissTask` 写入后 `dismissedTaskIds[sessionId]` 含该 id 且去重。

## 影响面

- 改动文件 2 个，均为 web 包；无后端、无 schema/协议、无 migration。
- `dismissedTaskIds` 为新增可选状态，旧逻辑不受影响。

# 技术设计

## 架构概览

四个修复，涉及前端（web）和后端（server/core）的修改。

```mermaid
graph TD
    A1[#261 skill-stats 降频] --> A1a[前端: 轮询 5s → 5min]
    A2[文件树事件驱动] --> A2a[后端: tool 执行后 emit workspace:changed]
    A2 --> A2b[前端: 监听事件 invalidate file-tree + 兜底 1min]
    B[#273 plan 状态恢复] --> B1[后端: subscribe 时推送 PLAN.yaml]
    B --> B2[前端: pending 暂存机制]
    C[#280 patch 跳过失败 Write] --> C1[前端: _patchPlanWriteArguments 增加校验]
```

## 修改方案

### Fix 1a: skill-stats 轮询降频 (#261)

**根因**：`useSkillStats` 以 5 秒间隔轮询 `/skill-stats`，产生大量无意义请求。

**方案**：直接降低轮询频率至 5 分钟。

**修改文件**：`web/packages/core/src/hooks/use-skill-stats.ts`

`refetchInterval` 从 5000 改为 300_000（5 分钟）。

### Fix 1b: 文件树事件驱动刷新

**根因**：FileTree 组件在 streaming 时每 5 秒轮询 `/ls` 接口更新文件列表，产生大量请求。

**方案**：事件驱动 + 1 分钟兜底轮询。

#### 后端：tool 执行后推送 `workspace:changed` 事件

在 `tool:result:done` 事件之后，检查工具名称是否为 `Write`、`Edit` 或 `run_skill_tool`，如果是则 emit 一个 `workspace:changed` 事件。

**实现位置**：`core/src/blade_agent/core/executor/agent_loop.py`

```python
if fn_name in {"Write", "Edit", "run_skill_tool"}:
    emit(event_handler, "workspace:changed", session_id)
```

通过 SocketBridge 自动转发到前端，无需修改 bridge.py。

#### 前端：监听事件 + 降低兜底轮询

**修改文件**：`web/packages/core/src/api/socket.ts`

新增 `workspace:changed` 事件监听，收到后 invalidate file-tree queries：

```typescript
s.on("workspace:changed", () => {
  if (!this.subscribedSession) return
  const queryClient = (globalThis as { __agentQueryClient?: QueryClientLike }).__agentQueryClient
  if (!queryClient) return
  void queryClient.invalidateQueries({ queryKey: ["file-tree", this.subscribedSession] })
})
```

**修改文件**：`web/apps/web/src/components/workspace/FileTree.tsx`

所有 `refetchInterval: isStreaming ? 5_000 : false` 改为 `refetchInterval: isStreaming ? 60_000 : false`（1 分钟兜底）。

### Fix 2: 页面刷新后 plan 状态恢复 (#273)

**根因**：`session:subscribe` 只做了 `enter_room`，没有推送当前 PLAN.yaml 的最新内容。刷新后前端从历史 Write tool call 的 arguments 中取到的是规划阶段的原始内容，不含执行阶段的 status 更新。

**方案**：在 subscribe handler 中推送最新 PLAN.yaml + 前端 pending 暂存机制。

#### 后端修改

**修改文件**：`server/src/blade_agent/server/socketio_handlers.py`

在 `subscribe` handler 中，`enter_room` 之后，使用 `asyncio.to_thread` 异步读取文件避免阻塞事件循环：

```python
try:
    engine = get_engine()
    plan_file = engine.get_session_sandbox(session_id) / "PLAN.yaml"
    if plan_file.exists():
        plan_yaml = await asyncio.to_thread(plan_file.read_text, encoding="utf-8")
        if plan_yaml.strip():
            await sio.emit(
                "plan:status:update",
                {"plan_yaml": plan_yaml, "session_id": session_id, "_statuses": {}},
                to=sid,
            )
except Exception:
    log.exception("Failed to read PLAN.yaml for session %s", session_id)
```

使用 `to=sid`（只发给当前客户端）。`except Exception` 确保文件读取失败不中断 subscribe。

#### 前端：pending 暂存机制

**问题**：subscribe 推送的 `plan:status:update` 可能在历史消息加载完成前到达（`setActiveSession` 先 subscribe 再异步加载消息），导致 `_patchPlanWriteArguments` 因 messages 为空而丢弃。切换回已缓存 session 时，即时 patch 也会被后续 `setMessages` 覆盖。

**方案**：`plan:status:update` handler 始终将 plan_yaml 存入 `_pendingPlanYaml` Map，同时如果 messages 已存在也立即 patch（支持运行时实时更新）。历史消息加载完成后调用 `applyPendingPlanYaml()` 重新应用。

**修改文件**：`web/packages/core/src/api/socket.ts`

- 新增 `private _pendingPlanYaml: Map<string, string>`
- `plan:status:update` handler：始终 set pending，同时尝试立即 patch
- 新增 `applyPendingPlanYaml(sessionId)` public 方法
- `subscribe()` 中清除旧 pending

**修改文件**：`web/packages/core/src/stores/session-store.ts`

消息加载完成后调用 `agentSocket.applyPendingPlanYaml(id)`。

### Fix 3: _patchPlanWriteArguments 跳过失败 Write (#280)

**根因**：`_patchPlanWriteArguments` 反向遍历时未检查 `status` 和 `result`，与 `parse-plan-messages.ts` 不一致。

**方案**：对齐过滤逻辑。

**修改文件**：`web/packages/core/src/api/socket.ts`

```typescript
if (tc.status && tc.status !== "done") continue
if (typeof tc.result === "string" && tc.result.startsWith("错误")) continue
```

使用 `tc.status && tc.status !== "done"` 兼容 status 字段缺失的旧数据。

## 需要修改的文件清单

| 文件 | 修改内容 |
|------|---------|
| `core/src/blade_agent/core/executor/agent_loop.py` | tool 执行后条件 emit `workspace:changed` |
| `server/src/blade_agent/server/socketio_handlers.py` | subscribe 时推送 PLAN.yaml + session 归属校验 |
| `web/packages/core/src/api/socket.ts` | 监听 `workspace:changed` invalidate file-tree；plan pending 暂存；patch 跳过失败 Write |
| `web/packages/core/src/stores/session-store.ts` | 消息加载后 apply pending plan yaml |
| `web/packages/core/src/hooks/use-skill-stats.ts` | refetchInterval 5s → 5min |
| `web/apps/web/src/components/workspace/FileTree.tsx` | streaming 兜底轮询 5s → 1min |

## 测试策略

- **#261**：启动前后端，观察 Network 面板确认 skill-stats 轮询间隔为 5 分钟
- **文件树**：让 agent 执行 Write 工具后确认文件树自动刷新；确认 streaming 时兜底轮询为 1 分钟
- **#273**：进入执行模式让 plan 进度更新，刷新页面确认 plan 状态不回退
- **#280**：需要构造一个 Write PLAN.yaml 失败的场景，确认 patch 跳过失败调用

## 安全考虑

额外加固了 socketio subscribe/chat:send 的 session 归属校验（`_require_session_owner`）。`session.user_id` 为空时仍允许访问的问题已提 #289 跟踪。

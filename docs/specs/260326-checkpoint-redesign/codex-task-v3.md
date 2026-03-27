# Codex 任务 V3：三项改进

读取以下文件理解现有代码：
- core/src/blade_agent/core/session.py（ConversationLog 类）
- core/src/blade_agent/core/engine.py（Engine 类，rewind 方法）
- server/src/blade_agent/server/routes/sessions.py（API 路由）
- web/apps/web/src/components/session/SessionDetail.tsx（前端组件）
- web/packages/core/src/api/sessions.ts（前端 API client）
- web/packages/core/src/api/socket.ts（socket 事件处理）

## 任务 1：后端新增 switch_branch API

目的：切换到某个分支的末尾状态（不 rewind，不把消息放入 input）。

### ConversationLog 新增方法 `switch_to_branch(entry_id)`

```python
def switch_to_branch(self, entry_id: str) -> dict:
    """Switch to the branch ending at the given user message.

    Unlike rewind_to which goes BEFORE the message, this sets leaf_id
    to the last descendant of entry_id (following the chain forward).
    """
    entry = self.by_id.get(entry_id)
    if not entry:
        raise ValueError(f"Entry '{entry_id}' not found")

    # Find the last descendant: build children map, then follow the chain
    # from entry_id to the last node that has no children
    children_map = {}
    for e in self.entries:
        eid = e.get("id")
        pid = e.get("parent_id")
        if eid and pid:
            children_map.setdefault(pid, []).append(eid)

    # Follow chain from entry_id to leaf
    current = entry_id
    while current in children_map:
        # Take the first child (could be any, but prefer the one that was
        # most recently added = last in list)
        current = children_map[current][-1]

    self.leaf_id = current

    # Write rewind marker to persist the switch
    marker = RewindMarkerEntry(timestamp=_now(), target_id=current)
    self._persist_entry(marker)

    return {"id": entry_id, "leaf_id": current}
```

### Engine 新增方法 `switch_branch(session_id, checkpoint_id)`

类似 `rewind()` 但调用 `switch_to_branch` 而非 `rewind_to`，不返回 content（不回填 input）。重置内存状态同 rewind。

### API 新增路由 `POST /api/sessions/{session_id}/switch-branch`

请求体：`{"checkpoint_id": "..."}`
响应：`{"id": "...", "leaf_id": "..."}`

## 任务 2：前端 streaming 结束时刷新 checkpoints

在 SessionDetail.tsx 中，监听 `isStreaming` 从 true 变为 false 时，invalidate `["checkpoints", session.id]`。

实现方式：用 useRef 记录上一次的 isStreaming 值，在渲染时比较：

```typescript
const prevStreamingRef = useRef(isStreaming)
if (prevStreamingRef.current && !isStreaming) {
  void queryClient.invalidateQueries({ queryKey: ["checkpoints", session.id] })
}
prevStreamingRef.current = isStreaming
```

## 任务 3：前端去掉确认弹窗

- 移除 AlertDialog 的 import 和所有相关代码（selectedNode 状态、AlertDialog.Root 等）
- 移除 `@radix-ui/react-alert-dialog` 的 import
- 点击非活跃节点直接调用 rewindToNode（不弹窗）
- handleNodeSelect 简化：所有节点直接 rewindToNode
- handleVirtualClick：非活跃虚拟节点调用新的 switch-branch API

### 前端 API client 新增

在 web/packages/core/src/api/sessions.ts 新增：

```typescript
export async function switchBranch(
  sessionId: string,
  checkpointId: string,
): Promise<{ id: string; leaf_id: string }> {
  return apiFetch(`/api/sessions/${sessionId}/switch-branch`, {
    method: "POST",
    body: JSON.stringify({ checkpoint_id: checkpointId }),
  })
}
```

### handleVirtualClick 改为调用 switch-branch

```typescript
async function handleVirtualClick(node: LayoutNode) {
  if (isBusy || !node.isVirtual) return
  const leafId = node.content
  if (!leafId || node.isActive) return  // active = already here

  setPendingNodeId(node.id)
  try {
    await sessionsApi.switchBranch(session.id, leafId)
    setActiveSession(session.id)
    await queryClient.invalidateQueries({ queryKey: ["checkpoints", session.id] })
  } finally {
    setPendingNodeId(null)
  }
}
```

## 测试

在 tests/test_resume.py 新增 test_switch_to_branch 测试：
- 创建分支（A→B, rewind to A, add C）
- switch_to_branch(B 的 id)
- 验证 leaf_id 指向 B 之后的最后一个 entry
- 验证 build_context 包含 B 的消息

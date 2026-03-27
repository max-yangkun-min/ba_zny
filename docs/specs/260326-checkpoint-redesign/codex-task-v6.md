# Codex 任务 V6：统一 checkout API + 前端对接

读取以下文件理解现有代码：
- core/src/blade_agent/core/session.py（ConversationLog: rewind_to, switch_to_branch）
- core/src/blade_agent/core/engine.py（Engine: rewind, switch_branch）
- server/src/blade_agent/server/routes/sessions.py（API 路由）
- web/apps/web/src/components/session/SessionDetail.tsx（前端）
- web/packages/core/src/api/sessions.ts（前端 API client）
- tests/test_resume.py（测试）

## 任务 1：后端统一为 checkout

### ConversationLog 新增 `checkout(entry_id, position)` 方法

```python
def checkout(self, entry_id: str, position: str = "before") -> dict:
    """Checkout conversation to a specific position relative to a user message.

    position="before": go to just before the message (rewind). Returns message text.
    position="turn_end": go to the end of the branch containing this message. No text returned.
    """
    entry = self.by_id.get(entry_id)
    if not entry:
        raise ValueError(f"Entry '{entry_id}' not found")
    msg = entry.get("message", {})
    if msg.get("role") != "user":
        raise ValueError(f"Entry '{entry_id}' is not a user message")

    if position == "before":
        # Same as current rewind_to
        parent_id = entry.get("parent_id")
        self.leaf_id = parent_id
        marker = RewindMarkerEntry(timestamp=_now(), target_id=parent_id)
        self._persist_entry(marker)
        return {"id": entry_id, "content": _extract_text(msg.get("content", "")), "position": "before"}

    elif position == "turn_end":
        # Same as current switch_to_branch: find last descendant
        children_map = {}
        for e in self.entries:
            eid = e.get("id")
            pid = e.get("parent_id")
            if eid and pid:
                children_map.setdefault(pid, []).append(eid)

        current = entry_id
        while current in children_map:
            current = children_map[current][-1]

        self.leaf_id = current
        marker = RewindMarkerEntry(timestamp=_now(), target_id=current)
        self._persist_entry(marker)
        return {"id": entry_id, "content": "", "position": "turn_end"}

    else:
        raise ValueError(f"Invalid position: {position}")
```

### Engine 新增 `checkout(session_id, checkpoint_id, position)` 方法

合并现有 rewind 和 switch_branch 的共同逻辑（重置内存状态、发 session:rewind 事件）。调用 ConversationLog.checkout。

### API 路由：新增 `POST /api/sessions/{session_id}/checkout`

请求体：`{"checkpoint_id": "...", "position": "before" | "turn_end"}`
响应：`{"id": "...", "content": "...", "position": "..."}`

### 保留旧路由

`rewind` 和 `switch-branch` 路由暂时保留，内部改为调用 checkout。避免破坏已有前端。

## 任务 2：前端 API client 新增 checkoutSession

在 web/packages/core/src/api/sessions.ts 新增：

```typescript
export async function checkoutSession(
  sessionId: string,
  checkpointId: string,
  position: "before" | "turn_end",
): Promise<{ id: string; content: string; position: string }> {
  return apiFetch(`/api/sessions/${sessionId}/checkout`, {
    method: "POST",
    body: JSON.stringify({ checkpoint_id: checkpointId, position }),
  })
}
```

## 任务 3：前端 SessionDetail 对接 checkout

修改 SessionDetail.tsx：

### rewindToNode 改名为 checkoutNode，支持 position 参数

```typescript
async function checkoutNode(node: CheckpointNode, position: "before" | "turn_end") {
  if (isBusy) return
  setPendingNodeId(node.id)
  try {
    const result = await sessionsApi.checkoutSession(session.id, node.id, position)
    if (result.position === "before" && result.content.trim()) {
      setRewindDraft(session.id, result.content)
    }
    setActiveSession(session.id)
    await queryClient.invalidateQueries({ queryKey: ["checkpoints", session.id] })
  } finally {
    setPendingNodeId(null)
  }
}
```

### handleNodeSelect：实心节点 → checkout before

```typescript
async function handleNodeSelect(node: LayoutNode) {
  if (isBusy) return
  const sourceNode = nodeMap.get(node.id)
  if (!sourceNode) return
  await checkoutNode(sourceNode, "before")
}
```

### handleVirtualClick：虚拟节点 → checkout turn_end

```typescript
async function handleVirtualClick(node: LayoutNode) {
  if (isBusy || !node.isVirtual) return
  const leafId = node.content
  if (!leafId) return
  if (node.isActive) return  // already here
  const sourceNode = nodeMap.get(leafId)
  if (!sourceNode) return
  await checkoutNode(sourceNode, "turn_end")
}
```

## 任务 4：补充测试

在 tests/test_resume.py 新增：
- test_checkout_before（等效 rewind）
- test_checkout_turn_end（等效 switch_branch）

## 任务 5：清理

从 SessionDetail.tsx 移除 rewindToNode 函数（已被 checkoutNode 替代）。
从 SessionDetail.tsx 移除对 sessionsApi.rewindSession 和 sessionsApi.switchBranch 的调用。

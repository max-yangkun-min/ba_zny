# 技术设计文档

## 架构概览

本次改动涉及四个层面：

1. **后端 Core 层**：修改 `list_user_checkpoints()` 返回带 `parent_id` 的扁平节点列表 + `leaf_id`，过滤 system-reminder
2. **后端 API 层**：修改 checkpoints API 响应格式
3. **前端组件层**：左下角迷你概览 + 侧边抽屉展开完整树形图（react-d3-tree）
4. **前端数据流**：rewind 后回填消息到 ChatInput

### UI 布局方案

左下角空间有限（max-h-36 = 144px），无法放下完整树形图。采用**两级布局**：

- **左下角迷你概览**：显示当前分支位置（如「第 3 条消息 · 2 个分支」）+ 「查看历史」按钮
- **侧边抽屉**：点击「查看历史」后，从左侧滑出抽屉面板，显示完整的 react-d3-tree 树形图，支持缩放和拖拽

```mermaid
graph TD
    subgraph 左下角迷你概览
        A[历史回溯 + HelpCircle]
        B[当前位置: 第3条 · 2个分支]
        C[查看历史 按钮]
    end
    C -->|点击| D[侧边抽屉]
    subgraph 侧边抽屉
        E[react-d3-tree 完整树形图]
        F[节点可点击 → 确认弹窗 → rewind]
    end
```

## 需要修改的文件清单

| 文件 | 改动 |
|------|------|
| `core/src/blade_agent/core/session.py` | 修改 `list_user_checkpoints()` 增加 system-reminder 过滤、返回 `parent_id`；新增带缓存的祖先查找 |
| `core/src/blade_agent/core/engine.py` | 修改 `list_checkpoints()` 返回 `{nodes, leaf_id}` |
| `server/src/blade_agent/server/routes/sessions.py` | 修改 checkpoints API 响应格式 |
| `web/apps/web/src/components/session/SessionDetail.tsx` | 重构为迷你概览 + 抽屉入口 |
| `web/apps/web/src/components/session/HistoryDrawer.tsx` | **新增**：侧边抽屉组件，包含 react-d3-tree |
| `web/packages/core/src/api/sessions.ts` | 更新 `getSessionCheckpoints` 类型定义 |
| `web/packages/core/src/stores/session-store.ts` | 新增 session-scoped `rewindDrafts` |
| `web/packages/core/src/components/chat/ChatInput.tsx` | 消费 `rewindDraft` 回填编辑器 |
| `web/packages/core/src/api/socket.ts` | rewind 事件中 invalidate checkpoints 缓存 |
| `web/apps/web/package.json` | 新增 `react-d3-tree`、`@radix-ui/react-alert-dialog`、`@radix-ui/react-tooltip` |
| `tests/test_resume.py` | 新增 system-reminder 过滤和 parent_id 的单元测试 |

## 详细设计

### 1. 后端：树结构数据 + 过滤（需求 2 + 5）

#### 1.1 修改 `list_user_checkpoints()` 返回树结构

核心改动：返回 `{nodes, leaf_id}` 而非 `list[dict]`，每个 node 增加 `parent_id` 字段（指向最近的用户消息祖先）。

**性能优化（采纳 Codex 建议）**：不为每个节点独立回溯祖先链，而是**单次遍历全量 entries 构建缓存**：

```python
def list_user_checkpoints(self) -> dict:
    from .executor.compaction import COMPACTION_SUMMARY_PREFIX

    user_ids: set[str] = set()
    user_nodes: list[dict] = []

    # 单次遍历：收集用户消息 + 过滤
    for entry in self.entries:
        if entry.get("kind") != EntryKind.MESSAGE:
            continue
        msg = entry.get("message", {})
        if msg.get("role") != "user":
            continue
        content = msg.get("content", "")
        if isinstance(content, str) and COMPACTION_SUMMARY_PREFIX in content:
            continue
        if _is_system_reminder(content):
            continue
        user_ids.add(entry["id"])
        user_nodes.append(entry)

    # 单次构建：每个 entry ID → 最近用户祖先 ID（带路径压缩缓存）
    ancestor_cache: dict[str, str | None] = {}

    def find_user_ancestor(entry_id: str | None) -> str | None:
        if entry_id is None:
            return None
        if entry_id in ancestor_cache:
            return ancestor_cache[entry_id]
        # 收集路径以便路径压缩
        path: list[str] = []
        current = entry_id
        result = None
        while current and current not in ancestor_cache:
            if current in user_ids:
                result = current
                break
            path.append(current)
            parent = self.by_id.get(current, {}).get("parent_id")
            current = parent
        # 如果通过缓存命中
        if result is None and current and current in ancestor_cache:
            result = ancestor_cache[current]
        # 路径压缩：所有经过的中间节点都指向同一个结果
        for p in path:
            ancestor_cache[p] = result
        if entry_id not in ancestor_cache:
            ancestor_cache[entry_id] = result
        return result

    # 构建结果
    result = []
    for entry in user_nodes:
        raw_parent = entry.get("parent_id")
        tree_parent = find_user_ancestor(raw_parent)
        content = entry.get("message", {}).get("content", "")
        text = _extract_text(content)
        preview = text[:80] if text else ""
        result.append({
            "id": entry["id"],
            "parent_id": tree_parent,
            "timestamp": entry.get("timestamp", ""),
            "content_preview": preview,
            "content": text,  # 始终返回纯文本
        })

    # 找到活跃链上最后一个用户消息
    active_leaf = find_user_ancestor(self.leaf_id)
    if active_leaf is None and self.leaf_id in user_ids:
        active_leaf = self.leaf_id

    return {"nodes": result, "leaf_id": active_leaf}
```

**复杂度**：`find_user_ancestor` 使用路径压缩，总体 O(n) 摊还，每个节点最多被访问两次。

#### 1.2 system-reminder 过滤

```python
import re

_SYSTEM_REMINDER_RE = re.compile(
    r"^\s*<system-reminder>\s*[\s\S]*?\s*</system-reminder>\s*$", re.IGNORECASE
)

def _is_system_reminder(content) -> bool:
    if isinstance(content, str):
        return bool(_SYSTEM_REMINDER_RE.match(content))
    if isinstance(content, list):
        text = "".join(
            part.get("text", "") for part in content
            if isinstance(part, dict) and part.get("type") == "text"
        )
        return bool(_SYSTEM_REMINDER_RE.match(text))
    return False

def _extract_text(content) -> str:
    """从 MessageContent 中提取纯文本。"""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(
            part.get("text", "") for part in content
            if isinstance(part, dict) and part.get("type") == "text"
        )
    return str(content)
```

#### 1.3 修改 engine 和 API 路由

```python
# engine.py - list_checkpoints() 返回类型从 list[dict] 改为 dict
def list_checkpoints(self, session_id: str) -> dict:
    session_dir = self._workspace / session_id
    conv_log = ConversationLog(session_dir)
    if not conv_log.load():
        return {"nodes": [], "leaf_id": None}
    return conv_log.list_user_checkpoints()

# routes/sessions.py - 无需改动路由签名，返回格式自然变更
```

### 2. 前端：迷你概览 + 侧边抽屉（需求 2）

#### 2.1 迷你概览（SessionDetail 改造）

```typescript
// SessionDetail.tsx
function SessionDetail({ session }: { session: SessionInfo }) {
  const [drawerOpen, setDrawerOpen] = useState(false)
  const { data: tree } = useQuery({
    queryKey: ["checkpoints", session.id],
    queryFn: () => sessionsApi.getSessionCheckpoints(session.id),
  })

  const branchCount = useMemo(() => {
    if (!tree?.nodes.length) return 0
    // 计算分支数：有多少节点共享同一个 parent_id
    const childCounts = new Map<string | null, number>()
    for (const node of tree.nodes) {
      childCounts.set(node.parent_id, (childCounts.get(node.parent_id) ?? 0) + 1)
    }
    return [...childCounts.values()].filter(c => c > 1).length
  }, [tree])

  // 当前位置：活跃链上的第几条消息
  const currentPosition = useMemo(() => {
    if (!tree?.leaf_id || !tree.nodes.length) return 0
    const nodeMap = new Map(tree.nodes.map(n => [n.id, n]))
    let count = 0
    let current: string | null = tree.leaf_id
    while (current) {
      count++
      current = nodeMap.get(current)?.parent_id ?? null
    }
    return count
  }, [tree])

  return (
    <div className="space-y-2 px-3 py-3">
      {/* 标题 + 帮助图标 */}
      <div className="flex items-center gap-1.5">
        <span className="text-[10px] uppercase tracking-wide text-muted-foreground">
          历史回溯
        </span>
        <Tooltip content="回到之前的对话节点，从那里探索不同的方向">
          <HelpCircle size={11} className="text-muted-foreground" />
        </Tooltip>
      </div>

      {tree?.nodes.length ? (
        <>
          <div className="text-xs text-muted-foreground">
            第 {currentPosition} 条消息
            {branchCount > 0 && ` · ${branchCount} 个分支`}
          </div>
          <button onClick={() => setDrawerOpen(true)} className="...">
            查看历史
          </button>
        </>
      ) : (
        <span className="text-xs text-muted-foreground">暂无历史</span>
      )}

      <HistoryDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        tree={tree}
        sessionId={session.id}
      />
    </div>
  )
}
```

#### 2.2 侧边抽屉（HistoryDrawer 新组件）

从左侧滑出的抽屉面板，包含完整的 react-d3-tree 树形图。

```typescript
// HistoryDrawer.tsx
function HistoryDrawer({ open, onClose, tree, sessionId }) {
  const treeData = useMemo(() => tree ? buildTreeData(tree) : null, [tree])

  return (
    // CSS transition 动画 + overlay
    <aside className={`fixed inset-y-0 left-0 z-50 w-80 bg-card border-r
      transform transition-transform ${open ? 'translate-x-0' : '-translate-x-full'}`}>
      <header>
        <h3>历史回溯</h3>
        <button onClick={onClose}>关闭</button>
      </header>
      <div className="flex-1 overflow-hidden">
        {treeData && (
          <Tree
            data={treeData}
            orientation="vertical"
            pathFunc="step"
            renderCustomNodeElement={renderNode}
            onNodeClick={handleNodeClick}
            collapsible={false}
            zoomable={true}   // 允许缩放
            draggable={true}  // 允许拖拽
            nodeSize={{ x: 120, y: 60 }}
            separation={{ siblings: 1, nonSiblings: 1.2 }}
          />
        )}
      </div>
    </aside>
  )
}
```

#### 2.3 数据转换：扁平节点 → RawNodeDatum

采纳 Codex 建议，增加规范化处理：

```typescript
function buildTreeData(tree: CheckpointTree): RawNodeDatum | null {
  if (tree.nodes.length === 0) return null

  // 1. 建 id → node 映射
  const nodeMap = new Map(tree.nodes.map(n => [n.id, n]))

  // 2. 构建 children map，不存在的 parent_id 提升为根
  const childrenMap = new Map<string | null, CheckpointNode[]>()
  for (const node of tree.nodes) {
    const parentId = node.parent_id !== null && nodeMap.has(node.parent_id)
      ? node.parent_id
      : null  // 孤儿节点提升为根
    if (!childrenMap.has(parentId)) childrenMap.set(parentId, [])
    childrenMap.get(parentId)!.push(node)
  }

  // 3. 收集活跃链 ID 集合
  const activeIds = new Set<string>()
  let cur: string | null = tree.leaf_id
  while (cur && nodeMap.has(cur)) {
    activeIds.add(cur)
    cur = nodeMap.get(cur)!.parent_id
  }

  // 4. 递归构建树（带环检测）
  const visiting = new Set<string>()
  function buildNode(node: CheckpointNode): RawNodeDatum {
    if (visiting.has(node.id)) {
      return { name: "⚠ 循环引用" }  // 环检测降级
    }
    visiting.add(node.id)
    const children = childrenMap.get(node.id) ?? []
    const result: RawNodeDatum = {
      name: node.content_preview || "(空消息)",
      attributes: {
        id: node.id,
        active: activeIds.has(node.id),
        isLeaf: node.id === tree.leaf_id,
      },
      children: children.map(buildNode),
    }
    visiting.delete(node.id)
    return result
  }

  const roots = childrenMap.get(null) ?? []
  if (roots.length === 0) return null
  if (roots.length === 1) return buildNode(roots[0])

  // 多根时创建虚拟根（不可点击、不可回退）
  return {
    name: "",
    attributes: { virtual: true },
    children: roots.map(buildNode),
  }
}
```

#### 2.4 自定义节点渲染

节点使用纯 SVG 圆点 + 短文本标签，适配抽屉宽度：

```typescript
const renderNode: RenderCustomNodeElementFn = ({ nodeDatum, onNodeClick }) => {
  const attrs = nodeDatum.attributes ?? {}
  if (attrs.virtual) return <g />  // 虚拟根不渲染

  const isActive = attrs.active === true
  const isCurrentLeaf = attrs.isLeaf === true

  return (
    <g onClick={onNodeClick} className="cursor-pointer">
      <circle
        r={isCurrentLeaf ? 7 : 5}
        fill={isCurrentLeaf ? "#34d399" : isActive ? "#60a5fa" : "#6b7280"}
        stroke={isActive ? "#93c5fd" : "#374151"}
        strokeWidth={1.5}
      />
      <text x={14} y={4} fontSize={11} fill={isActive ? "#e5e7eb" : "#9ca3af"}>
        {nodeDatum.name.slice(0, 20)}{nodeDatum.name.length > 20 ? "…" : ""}
      </text>
    </g>
  )
}
```

### 3. 确认弹窗（需求 3）

使用 `@radix-ui/react-alert-dialog`。

- 点击**非活跃链上的节点**时弹出确认
- 点击**活跃链上的节点**（包括当前 leaf）时不弹窗
- 虚拟根节点不可点击
- 弹窗内容：
  - 标题：「切换到此对话分支」
  - 正面价值：「回到这个节点，探索不同的对话方向。」
  - 消息预览（使用 `content_preview`）
  - 「取消」+「确认切换」（loading 状态防重复）

**streaming 时禁用**：`SessionDetail` 从 `useChatStore` 直接读取 `isStreaming[session.id]`（采纳 Codex 建议），streaming 时「查看历史」按钮禁用，树中节点也禁用点击。

### 4. 帮助图标（需求 6）

使用 `@radix-ui/react-tooltip`，`HelpCircle` 图标（lucide-react）。
Tooltip 内容：「回到之前的对话节点，从那里探索不同的方向」

### 5. 回填消息到输入框（需求 4）

**实现路径（采纳 Codex 建议，统一使用 store）：**

1. `session-store` 新增 `rewindDrafts: Record<string, string>`
2. `rewindSession()` API 成功回调中立即写 `rewindDrafts[sessionId]`
3. `session:rewind` socket 事件只负责 reload 历史 + invalidate checkpoints 缓存，不参与 draft
4. `ChatInput` 消费 `rewindDrafts[activeSessionId]`，应用后清空

**回填技术细节：**
- 后端 `content` 已统一转为纯文本（`_extract_text()`），前端无需再提取
- 使用 `editor.commands.insertContent({ type: "text", text: draft })` 避免 HTML 解析
- 空文本不回填

### 6. 文案更新（需求 1）

| 原文案 | 新文案 |
|--------|--------|
| 检查点 | 历史回溯 |
| 暂无检查点 | 暂无历史 |

## 技术栈与选型

| 选型 | 理由 |
|------|------|
| `react-d3-tree` v3.6.6 | 明确支持 React 19，声明式树形数据，支持自定义节点和缩放拖拽 |
| `@radix-ui/react-alert-dialog` | 项目已使用 Radix UI 生态，AlertDialog 语义正确 |
| `@radix-ui/react-tooltip` | 轻量、与现有 Radix 生态一致 |
| Zustand `rewindDrafts` | 跨组件通信，session-scoped 避免污染 |

依赖安装在 `web/apps/web/package.json`。

## 测试策略

- **后端单元测试**：
  - system-reminder 消息被过滤
  - `parent_id` 正确指向最近的用户消息祖先（包括分支场景）
  - 路径压缩性能：大量 entries 下不退化
  - `leaf_id` 正确指向活跃链上最后一个用户消息
- **前端验证**：
  - 迷你概览正确显示当前位置和分支数
  - 抽屉正常打开/关闭
  - 树形图正确展示分支结构
  - 活跃链高亮，当前 leaf 有特殊标记
  - 点击非活跃节点弹出确认框
  - 点击活跃节点不弹框
  - 虚拟根不可点击
  - streaming 时禁用
  - 回退后输入框回填
  - 帮助图标 Tooltip 正常
  - checkpoints 缓存在 rewind 后刷新

## Codex 审查问题处置

| # | 问题 | 处置 |
|---|------|------|
| R1-1 | `_find_user_ancestor` O(n²) | 路径压缩缓存，摊还 O(n) |
| R1-2 | `_find_active_user_leaf` | 复用同一个缓存 |
| R2-1 | 左下角空间不足 | 迷你概览 + 侧边抽屉方案 |
| R2-2 | zoomable/draggable 关闭 | 抽屉中开启缩放和拖拽 |
| R2-3 | 节点宽度溢出 | 纯 SVG 圆点 + 短文本，不用 foreignObject |
| R3-1 | 孤儿节点丢失 | parent_id 不存在时提升为根 |
| R3-2 | 环检测 | buildNode 中 visiting 集合检测 |
| R3-3 | leaf_id 指向已过滤节点 | `find_user_ancestor(leaf_id)` 回溯到最近用户消息 |
| R3-4 | content 类型不一致 | 后端统一 `_extract_text()` 返回纯文本 |
| R3-5 | 虚拟根 | 不可点击，活跃链判定跳过 |
| R4-1 | streaming 状态缺失 | `SessionDetail` 从 `useChatStore` 读取 |
| R4-2 | draft 传递路径 | API 回调写 draft，socket 只负责 reload |

## 安全考虑

- system-reminder 内容在 API 层被过滤
- streaming 时禁用回退
- 弹窗确认防止误操作
- 前端环检测防止异常数据打挂渲染

# Codex 任务 V7：修复分支布局 — 同级子节点在同一行

读取 web/apps/web/src/components/session/SessionDetail.tsx。

## 问题

当前 buildLayoutNodes 用 DFS，所有节点按 DFS 序逐行排列。结果：

```
row 0: O (col 0)
row 1: A1 (col 0)
row 2: A2 (col 0)
row 3: virtual_A (col 0)
row 4: B1 (col 1)      ← 太远了，应该和 A1 同行
row 5: B2 (col 1)
row 6: virtual_B (col 1)
```

用户期望的布局：

```
row 0: O (col 0)
row 1: A1 (col 0)  +  B1 (col 1)    ← 同一行，因为都是 O 的子节点
row 2: A2 (col 0)  +  B2 (col 1)    ← 同一行
row 3: vA (col 0)  +  vB (col 1)    ← 同一行
```

也就是说：同一个父节点的子分支，它们的第 N 层子节点应该在同一行。

## 修改方案

### 1. 修改 buildLayoutNodes 算法

改为 BFS-like 的层级布局：

```typescript
function buildLayoutNodes(tree): LayoutGraph {
  // ... 前置逻辑不变（构建 childrenMap, activeIds 等）

  // 用队列做层级遍历
  // 每一行可能有多个节点（不同 column）
  // 规则：
  //   - 根节点在 row 0, col 0
  //   - 节点的第一个子节点在 (row+1, same_col)
  //   - 节点的第 N 个子节点在 (row+1, new_col)
  //   - 如果一行中某个 column 的节点有子节点，它们在下一行
  //   - 如果一行中最长的分支比其他分支长，短分支到 virtual 后就停了，长分支继续

  // 实际做法：先确定每个节点的 column，再确定 row
  // column: 递归分配，第一个子节点继承父 column，其余分配新 column
  // row: 不用 DFS 顺序，而是用树的深度来确定 row
  //   - root 的 depth=0
  //   - child 的 depth = parent.depth + 1
  //   - row = depth

  // 这样同一深度的节点自然在同一行！
}
```

关键改动：**用树的深度（depth from root）作为 row，而不是 DFS 顺序。**

每个节点的 depth = parent.depth + 1。根节点 depth = 0。

### 2. 修改渲染

因为同一行可能有多个节点（不同列），按钮不能用纵向流式布局了。改为绝对定位：

```tsx
<div className="relative" style={{ height: graphHeight }}>
  {layout.nodes.map((node) => (
    <button
      key={node.id}
      style={{
        position: "absolute",
        top: node.row * ROW_HEIGHT,
        left: 0,
        height: ROW_HEIGHT,
        // 整行宽度，但文字从节点的 column x 位置开始
      }}
    >
      {/* 圆点 + 文字 */}
    </button>
  ))}
</div>
```

每个按钮是绝对定位的，top = row * ROW_HEIGHT。如果同一行有两个节点，它们各自在不同的 x 位置。

但按钮的点击区域需要考虑：不能让两个按钮重叠。每个按钮的宽度应该限制在自己 column 的范围内。

简化方案：按钮只覆盖从自己 column 的 x 位置到右侧边界。如果同一行有多个节点，左边的按钮宽度到下一个 column 前截止。

或者更简单：按钮只有圆点部分可以点击（hover 时展示文字的方式不变）。

### 3. graphHeight 计算

graphHeight = (maxDepth + 1) * ROW_HEIGHT，其中 maxDepth 是树中最大深度（包括 virtual 节点）。

### 4. 连线

连线逻辑不变：从 parent(col, row) 到 child(col, row+1)。

同 column 的连线：竖直线
不同 column 的连线：从 parent 水平拉出到 child column，然后竖直下（只在同一行内转弯，因为分支子节点在 parent 下一行）

因为子节点就在父节点下一行，所以分叉线只需要从 (parentX, parentY) 到 (childX, childY)，水平 + 圆弧 + 短竖直即可。

### 5. Virtual 节点

每个叶子节点后面的 virtual 节点 depth = leaf.depth + 1，在叶子的下一行。

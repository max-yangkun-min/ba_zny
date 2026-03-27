# 技术设计 V2 — 纯 SVG/CSS 就地 Git Graph

## 架构概览

移除 react-d3-tree 和 HistoryDrawer 抽屉组件，在 SessionDetail 中就地渲染一个紧凑的 git graph。使用纯 SVG 画分支线和节点，CSS 变量保持 shadcn 风格。

## 需要修改的文件

| 文件 | 改动 |
|------|------|
| `web/apps/web/src/components/session/SessionDetail.tsx` | 完全重写：移除抽屉入口，就地渲染 git graph |
| `web/apps/web/src/components/session/HistoryDrawer.tsx` | **删除** |
| `web/apps/web/package.json` | 移除 `react-d3-tree` 依赖 |

## 详细设计

### 1. 就地 Git Graph 布局

```
┌─ 历史回溯 ⓘ ─────────────┐
│                              │
│  ● first question           │  ← 根节点
│  │                          │
│  ● second question          │  ← 活跃链节点（高亮）
│  ├─● branch msg             │  ← 分支节点（灰色）
│  │                          │
│  ◉ third question           │  ← 当前 leaf（实心+光环）
│                              │
│  暂无更多历史               │
└──────────────────────────────┘
```

**布局规则：**
- 每个节点占一行，高度固定 28px
- 左侧 SVG 区域宽 24px，画竖线和圆点
- 右侧文本区域显示 content_preview（截断到面板宽度）
- 容器 `max-h-48 overflow-y-auto`，节点多时可滚动
- 分支线用 SVG path 绘制，从父节点到子节点

### 2. SVG 绘制逻辑

将扁平节点列表转换为布局数据：

```typescript
interface LayoutNode {
  id: string
  column: number    // 0=主线, 1,2...=分支
  row: number       // 行号
  parentRow: number | null  // 父节点行号（用于画线）
  parentColumn: number | null
  isActive: boolean
  isCurrent: boolean
  preview: string
}
```

**列分配算法：**
1. 构建 children map
2. DFS 遍历树，主分支（活跃链）分配 column=0
3. 其他分支递增 column
4. 每个节点的 row 按 DFS 序分配

**SVG 元素：**
- 竖线：从父行到子行的同一 column
- 分叉线：从父节点(column, row) 到子节点(column+n, row+1) 的斜线
- 圆点：每个节点一个圆

### 3. 节点样式

使用项目 CSS 变量：

| 状态 | 圆点 | 文本 |
|------|------|------|
| 当前 leaf | `--primary` + 外圈光环 | `--foreground` 加粗 |
| 活跃链 | `--ring` | `--foreground` |
| 非活跃 | `--muted-foreground` | `--muted-foreground` |
| hover | border → `--ring` | — |

### 4. 交互

从 HistoryDrawer 中迁移以下逻辑到 SessionDetail：
- `buildTreeData` 中的孤儿节点提升、环检测逻辑 → 简化为 `buildLayoutNodes`
- AlertDialog 确认弹窗（点击非活跃节点触发）
- `handleNodeSelect` → rewindSession + setRewindDraft + fallback refresh
- streaming 时禁用所有节点点击

### 5. 移除的内容

- `react-d3-tree` 依赖
- `HistoryDrawer.tsx` 文件
- SessionDetail 中的 `drawerOpen` 状态和「查看历史」按钮

## 技术栈

不新增任何依赖。纯 SVG + CSS + 现有 Radix UI 组件。

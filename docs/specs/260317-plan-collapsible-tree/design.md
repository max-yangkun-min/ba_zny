# 技术设计

## 架构概览

两个独立改动，互不依赖：

1. **可折叠思维导图**：在 `PlanMindMap.tsx` 中增加 `expandedIds` 状态管理，点击节点切换展开/折叠
2. **滚动条样式**：修改 `app.css` 全局滚动条规则，增加 Firefox 兼容性

## 修改文件清单

| 文件 | 改动内容 |
|------|---------|
| `web/packages/core/src/components/plan/phases/PlanMindMap.tsx` | 增加折叠状态、点击交互、折叠指示器 |
| `web/apps/web/src/app.css` | 滚动条始终可见、样式优化、Firefox 兼容 |

## 详细设计

### 1. 可折叠思维导图

**状态管理：**
- `PlanMindMap` 组件内用 `useState<Set<string>>` 维护 `expandedIds`
- 默认值：初始化时将 root 节点和 depth=1 的节点 id 加入 expandedIds（即默认展开第 1 层）
- 通过 `useMemo` 根据 `root` 节点计算初始展开集合，避免 root 变化时丢失状态

**交互机制：**
- 有子节点的节点气泡改为可点击（加 `cursor-pointer`）
- 点击时 toggle 该节点 id 在 expandedIds 中的存在性
- 折叠时子树不渲染（与现有 `visibleDepth` 过滤逻辑类似）

**折叠指示器：**
- 在有子节点的节点气泡右侧显示一个小的 `ChevronRight` 图标
- 展开时旋转 90°，折叠时保持水平（`rotate-90` / 无旋转）
- 折叠状态下额外显示子节点数量徽标（如 `+3`），用 muted 样式

**渲染逻辑修改：**
- `MindMapSubtree` 接收 `expandedIds` 和 `onToggle` 回调
- 节点是否展开的判断：`expandedIds.has(node.id)`
- 折叠的节点不渲染 connector 和子树部分

### 2. 滚动条样式优化

**Webkit（Chrome/Edge/Safari）：**
```css
::-webkit-scrollbar {
  width: 6px;
  height: 6px;
}
::-webkit-scrollbar-track {
  background: hsl(222 12% 10% / 0.3);
}
::-webkit-scrollbar-thumb {
  background: hsl(222 12% 28% / 0.6);
  border-radius: 3px;
}
::-webkit-scrollbar-thumb:hover {
  background: hsl(222 12% 40% / 0.8);
}
```

**Firefox 兼容：**
```css
* {
  scrollbar-width: thin;
  scrollbar-color: hsl(222 12% 28% / 0.6) transparent;
}
```

**始终可见：**
- 使用 `overflow: scroll`（而非 auto）的方式不够优雅
- 更好的方案：保持 `overflow: auto`，但通过 `::-webkit-scrollbar` 设置非透明 track 背景 + `scrollbar-gutter: stable` 确保滚动条空间始终保留
- 对思维导图容器单独设置 `overflow-x: scroll` 确保横向滚动条始终可见

## 测试策略

- 视觉验证：用提供的大型 PLAN.yaml 在 /plan-dev 页面测试
- 跨浏览器：Chrome + Firefox 验证滚动条样式
- 交互：点击节点展开/折叠，确认子树正确显示/隐藏

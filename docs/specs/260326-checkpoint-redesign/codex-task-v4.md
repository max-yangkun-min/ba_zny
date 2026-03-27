# Codex 任务 V4：修复三个 git graph 问题

读取 web/apps/web/src/components/session/SessionDetail.tsx。

## 问题 1：分支位置稳定性

当前 buildLayoutNodes 把活跃链分配到 column 0，切换分支后活跃链变了，column 分配也变了，导致节点"跳位"。

修复：column 分配基于**树结构**而非活跃状态。规则：
- 根节点在 column 0
- 节点的**第一个子节点**继承父节点的 column
- 节点的第二个及之后的子节点分配新的 column（递增）
- 这样无论哪个分支是活跃的，column 分配都不变

具体改法：在 childSort 中**不要**按 activeIds 排序，只按 order 排序。walk 时第一个 child 继承 column，其余分配新 column。

## 问题 2：连线样式改为直线弯角（git 风格）

当前用贝塞尔曲线连接父子节点，应改为 git 风格的直角折线：

同 column（直线）：`M x y1 L x y2`

不同 column（折线）：从父节点垂直向下半格，然后水平到子 column，再垂直向下到子节点：
```
M fromX fromY
V (fromY + ROW_HEIGHT/2)
H toX
V toY
```

修改 buildEdgePath 函数实现这个逻辑。

## 问题 3：点击区域应覆盖圆圈

当前 SVG 是 z-10 + pointer-events-none，按钮是 z-0。点击应该能穿透到按钮。
但问题是用户感觉点击虚拟节点没反应。

修复方案：不用 SVG + 按钮分层的方式了。改为**每一行用一个 div 同时包含 SVG 圆点和文字**，整行可点击：

```tsx
{layout.nodes.map((node) => (
  <button
    key={node.id}
    onClick={...}
    className="flex h-8 w-full items-center gap-0 pr-2 text-left"
  >
    {/* 左侧固定宽度区域，内联 SVG 画圆点 */}
    <span className="relative flex h-full w-7 shrink-0 items-center justify-center">
      {/* 用 inline SVG 或 div 画圆点 */}
    </span>
    {/* 右侧文字 */}
    <span className="truncate text-xs">{node.preview}</span>
  </button>
))}
```

连线用一个独立的 SVG 绝对定位在容器中，只画线不画圆点，pointer-events-none。圆点在按钮内部渲染，这样点击圆点 = 点击按钮。

## 总结

改动限制在 SessionDetail.tsx 一个文件。保留所有已有的交互逻辑（rewindToNode、handleVirtualClick、handleNodeSelect）。只改布局算法、连线样式、渲染结构。

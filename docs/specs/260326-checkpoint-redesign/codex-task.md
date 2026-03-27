# Codex 任务：重写 SessionDetail SVG git graph

重写 web/apps/web/src/components/session/SessionDetail.tsx 中的 SVG git graph 渲染。当前实现有严重布局 bug。

先读取当前 SessionDetail.tsx 理解整体结构。保留以下已有逻辑不变：useQuery、AlertDialog、handleNodeSelect/handleVirtualClick/rewindToNode、Tooltip、streaming 禁用。

只重写以下部分：

## 1. buildLayoutNodes 函数

- DFS 遍历树，活跃链（leaf_id 回溯到根）始终 column 0
- 分支节点分配 column 1, 2, ...
- 每个叶子（无 children）后紧跟一个 isVirtual=true 虚拟节点，同一 column
- row 按 DFS 序递增，虚拟节点也占一行

## 2. SVG 渲染

- 竖线：同 column 从父到子
- 分叉线：父(col0, row_p) 到子(col_n, row_c) 贝塞尔曲线
- 普通节点：实心圆，活跃 hsl(var(--primary))，非活跃 hsl(var(--muted-foreground))
- isCurrent 节点：大实心圆 + 半透明光环
- 虚拟节点：虚线空心圆，连线虚线
- SVG z-10 在按钮层 z-0 之上

## 3. 坐标

- SVG_WIDTH = 28
- ROW_HEIGHT = 32
- column 0 x = 10
- column n x = 10 + n * 10
- y = row * ROW_HEIGHT + ROW_HEIGHT / 2

## 4. 按钮行

- grid-cols-[28px_minmax(0,1fr)]
- 不要整行 hover 背景色，hover 只改文字颜色
- 虚拟节点按钮不显示文字

## 5. 容器

- max-h-52 overflow-y-auto rounded-xl border

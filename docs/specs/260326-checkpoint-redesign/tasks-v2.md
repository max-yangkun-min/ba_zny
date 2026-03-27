# 实施计划 V2

- [ ] 1. 移除 react-d3-tree 依赖和 HistoryDrawer
  - 从 `web/apps/web/package.json` 移除 `react-d3-tree`
  - 删除 `web/apps/web/src/components/session/HistoryDrawer.tsx`
  - 运行 `pnpm install`
  - _需求：1_

- [ ] 2. 重写 SessionDetail 为就地 git graph
  - 完全重写 `SessionDetail.tsx`：移除抽屉相关代码，就地渲染纯 SVG git graph
  - 实现 `buildLayoutNodes()` 将扁平节点列表转换为布局数据（column 分配、活跃链检测、环检测、孤儿节点提升）
  - SVG 绘制：竖线连接、分叉线、圆点节点（活跃/非活跃/当前 leaf 三种样式）
  - 每个节点右侧显示 content_preview 截断文本
  - 容器 max-h-48 overflow-y-auto 支持滚动
  - 保留帮助图标 Tooltip
  - 集成 AlertDialog 确认弹窗（从 HistoryDrawer 迁移）
  - 集成 handleNodeSelect（rewindSession + setRewindDraft + fallback refresh）
  - streaming 时禁用节点交互
  - 使用 shadcn CSS 变量（--border, --primary, --muted-foreground, --ring 等）
  - _需求：2、3_

- [ ] 3. 自动化验证
  - `pnpm typecheck`
  - `pnpm lint`（biome）
  - 后端测试 `uv run pytest tests/test_resume.py`
  - 后端 lint `uv run ruff check`
  - _需求：全部_

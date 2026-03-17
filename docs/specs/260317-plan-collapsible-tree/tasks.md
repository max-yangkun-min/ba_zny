# 实施计划

- [ ] 1. 修改 PlanMindMap.tsx 增加折叠功能
  - 增加 `expandedIds` 状态，初始值为 root + depth=1 节点
  - 修改 `MindMapSubtree` 接收折叠状态和 toggle 回调
  - 有子节点的节点气泡变为可点击，点击 toggle 展开/折叠
  - 添加折叠指示器（ChevronRight 图标 + 子节点数量徽标）
  - 折叠时不渲染 connector 和子树
  - _需求：需求 1_

- [ ] 2. 修改 app.css 优化滚动条样式
  - 滚动条宽度从 3px 改为 6px
  - track 使用半透明深色背景（非全透明）
  - thumb 使用半透明样式，hover 时变亮
  - 增加 Firefox scrollbar-width/scrollbar-color 兼容
  - 思维导图容器确保横向滚动条可见
  - _需求：需求 2_

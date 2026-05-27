# 实施计划

- [x] 1. 明确右侧预览链路和现有高亮实现
  - 定位 `PreviewPanel`、`TextArtifactView`、`CollabEditor`、`code-highlight`
  - 确认不新增依赖，复用已有 Shiki 高亮工具
  - _需求：需求 1, 需求 2_

- [x] 2. 增加代码预览高亮插槽
  - 在 `CollabEditorProps` 中加入可选代码预览渲染函数
  - 在非 Markdown 预览模式优先调用渲染函数
  - _需求：需求 1_

- [x] 3. 复用统一语言识别和高亮渲染
  - 从 `code-highlight` 导出文件名到语言的解析函数
  - 在右侧文本产物预览中注入高亮代码预览组件
  - _需求：需求 1, 需求 2_

- [x] 4. 验证前端类型和样式规范
  - 运行 `cd web && pnpm typecheck`
  - 运行 `cd web && pnpm lint`
  - _需求：需求 1, 需求 2_

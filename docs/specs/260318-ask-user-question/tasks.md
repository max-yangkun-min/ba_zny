# 实施计划

- [x] 1. 创建 `ask-user-question.ts` — 工具定义与核心逻辑
  - TypeBox 参数 Schema
  - 单选实现（ctx.ui.select + 自动追加"其他"选项）
  - 多选实现（循环 select + "✓ 完成选择"）
  - 自由输入处理（ctx.ui.input）
  - 回答格式化（markdown 引用语法）
  - 导出 `createAskUserQuestionExtension` 工厂函数
  - _需求：1, 2, 3, 4, 5, 6_

- [x] 2. 注册 extension 到入口
  - 在 `index.ts` 中导入并添加到 extensions 列表
  - _需求：6_

- [x] 3. 在 plan-mode 中注册为可用工具
  - 在 `PLANNING_TOOL_NAMES` 中添加 `"askUserQuestion"`
  - _需求：6_

- [x] 4. 构建验证
  - `pnpm build` 确保编译通过
  - _需求：全部_

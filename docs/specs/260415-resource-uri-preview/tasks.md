# 实施计划

- [x] 1. 明确协议字段与边界
  - 查阅 `resourceHTML` 相关 spec，确认新增字段命名采用 `_meta.ui.resourceUri`
  - 明确本次不继续兼容 `preview_url` 等未约定字段
  - _需求：需求 1, 需求 3_

- [x] 2. 实现工具结果解析
  - 调整前端工具结果解析函数，只提取 `_meta.ui.resourceUri`
  - 支持可选标题字段 `_meta.ui.title` / `_meta.ui.resourceTitle`
  - _需求：需求 1, 需求 3_

- [x] 3. 接入自动打开与手动打开
  - 在 socket projection side effects 中自动推送 preview artifact
  - 在 ToolCallBlock 中补充“预览”按钮
  - _需求：需求 1, 需求 2_

- [x] 4. 验证
  - 运行前端 typecheck
  - 运行目标文件 lint
  - 运行前端 build
  - _需求：需求 1, 需求 2, 需求 3_

# 实施计划

- [ ] 1. ThinkingBlock: 初始展开，完成后自动折叠
  - 修改 `__init__` 中 `collapsed=False`
  - 修改 `finalize()` 添加 `self.collapsed = True`
  - _需求：需求 1_

- [ ] 2. ToolCallBlock: 结果显示在标题中
  - 修改 `set_result()` 更新标题追加结果预览
  - _需求：需求 2_

- [ ] 3. TUI 移除工具参数截断
  - 删除 `app.py` 中 60 字符截断逻辑
  - _需求：需求 3_

# 技术设计

## 概览

修复 TUI 端 ThinkingBlock 和 ToolCallBlock 的可见性问题，调整截断策略。

## 修改清单

### 1. TUI - ThinkingBlock（`tui/src/blade_agent/tui/widgets/messages.py`）

- 初始化时 `collapsed=False`（当前为 `True`）
- `finalize()` 中设置 `self.collapsed = True` 自动折叠

### 2. TUI - ToolCallBlock（`tui/src/blade_agent/tui/widgets/messages.py`）

- `set_result()` 时在标题中追加截断后的结果预览，让用户无需展开即可看到结果摘要
- 格式：`[tool] 工具名  参数 → 结果预览...`

### 3. TUI - 移除参数截断（`tui/src/blade_agent/tui/app.py`）

- 删除第 225-226 行的 60 字符截断逻辑
- 工具结果 500 字符截断保持不变

### 4. Web - 确认无需修改

- Web 端 ToolCallBlock 已在展开时显示完整参数（`formatArgs` 做 JSON pretty-print）
- 未展开时 CSS `truncate` 只截断结果预览显示，非数据截断
- 无需修改

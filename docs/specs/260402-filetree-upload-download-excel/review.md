# 代码审查结论

## 已修复

### 高
- `server/src/blade_agent/server/routes/sessions.py:687`：`filename` 为 `.`/`..` 或异常文件名时，原实现会在异常分支尝试 `unlink` 目录路径导致 500。已修复为在写前拒绝非法文件名，并用 `_safe_unlink_file` 做只删除普通文件的清理。
- `server/src/blade_agent/server/routes/sessions.py:662`：当上传路径已存在且不是目录时，原实现会直接 `mkdir` 抛 500。已修复为提前返回 `400`（`Upload path is not a directory`）。
- `web/apps/web/src/components/layout/LeftPanel.tsx`：上传成功后原刷新逻辑 `invalidateQueries(["file-tree"])` 会全量失效文件树缓存，存在不必要的全量重刷。已改为会话级前缀 `invalidateQueries(["file-tree", activeSession.id])`。

## 待确认（非阻塞）
- 目前未在本次 diff 中发现新的 SQL 注入、XSS 注入或鉴权绕过类安全问题。
- `.xlsm/.xlsb/.xlsx` 的预览仍依赖客户端解析能力，若文件格式解析失败会回退到“无法预览”；该行为在现有组件范围内属于可接受降级。
- 未发现 N+1 查询类回归；文件树加载仍为按需查询。

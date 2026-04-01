# 审查结论

## 1. 发现的问题（已修复）

- 高：`_parse_session_skill_meta()` 在读取本地 `SKILL.md`/`COMMAND.md` 时未对 `UnicodeError` 与解析异常做兜底，若文件编码异常或 frontmatter 值类型异常（例如 `name: 123`），`_get_session_local_skills()` 会抛异常导致 `chat()` 失败。已修复为在解析失败时降级为目录名+空描述，并将 `name/description` 做字符串归一化。
  - 位置：`core/src/blade_agent/core/engine.py`
  - 修复：`_parse_session_skill_meta()` 与新增单测。

- 中：`chat()` 里原先分别调用两次 ` _has_marker_in_log`（每次都线性扫描历史），引入重复 O(n) 文件回读开销。已修复为新增 `_scan_markers_in_log()`，一次扫描同时返回本地/远端 marker 状态。
  - 位置：`core/src/blade_agent/core/engine.py`
  - 修复：`chat()` 与 marker 检测逻辑。

## 2. 安全审计

- 通过 `html.escape` 对 `<skill>` 内容进行转义，未发现新增可执行注入类路径。
- `skills` 扫描仍通过工作区内部路径读取文件；在当前隔离范围内无新增未授权文件写入/外链读取行为。
- 未发现敏感凭据或 token 的新增泄露路径。

## 3. 剩余注意项（非阻塞）

- 远端技能查询在每次用户消息触发条件满足时都会再次触发；与现有行为一致，但如需降低远端 QPS 可考虑将“搜索尝试”状态持久化。
- 本地技能列表仅在首次未检测到 local marker 时重新扫描一次；会话过程中新增本地技能不会自动补充到已有 reminder 中。

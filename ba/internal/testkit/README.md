# 差分 fixture 协议

`scripts/export_go_fixtures.py` 只从测试 workspace 读取数据，输出目录包含：

- `manifest.json`：schema 版本、会话 ID 和复制文件的 SHA-256；
- `sessions/<id>/.blade/history/`：可安全解析的 `session.jsonl`、`tool-results/`、`subagents/` 文件；未识别的二进制 tool result、checkpoint blob，以及真实 `.blade/file-snapshots` 存储会被导出器拒绝（不会原样复制）；
- `database.json`：数据库中带 `session_id` 的表行；
- `expected/README.md`：说明如何在隔离环境录制真实 Python projection/API 基线；导出器不生成伪 baseline。

导出器会拒绝非法会话 ID、源目录中的符号链接和位于源 workspace 内的输出目录。字段名包含
`token`、`secret`、`password`、`cookie`、`authorization`、`api_key` 或 `email` 的值会替换为
`<redacted>`；用户 ID 替换为 `<user>`，workspace 绝对路径替换为 `<workspace>`。

Go 侧 `testkit.Normalize` 递归排序对象 key，保留数组顺序，并保持 `null` 与缺省字段的区别。
`ba diff --expected FILE --actual FILE` 在规范化后逐字节比较，失败返回非零状态并打印 expected/actual。
浮点、时间不在工具中擅自改写；Python 与 Go 必须按接口契约产生相同 JSON 表示。

## Projection 类型的 JSON 约定

投影 API 使用 Python `model_dump(mode="json")` 的完整输出：普通字段的默认值会
保留，`None` 输出为 `null`，而 `default_factory=list` 的字段输出空数组 `[]`。
因此 Go 投影类型不使用 `omitempty`；可选标量和对象使用指针以保留 `null`，
`blocks`、`tool_calls`、`suggestions`、`final_artifacts` 等默认列表保持为空数组。

状态枚举值为：turn `streaming`、`completed`、`paused`、`failed`、`interrupted`；
tool call `pending`、`done`、`error`、`cancelled`、`awaiting_answer`；context action
`published`、`retained`、`removed`；compaction trigger `auto`、`manual`、`forced_retry`。
Go 读取仍保留未知字符串以便转发，但状态转换入口必须通过 `Validate*` 显式拒绝未知值。

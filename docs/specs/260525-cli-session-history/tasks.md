# 实施计划

## 目标

为 `cli/` 模块新增 `blade session` 子命令组，实现对历史 Session 的查询、搜索、文件浏览和文件复制能力。

**只修改 Go CLI，不改后端 Python 代码。**

---

- [x] 1. 扩展 `client.Client` 添加 `GetBinary()` 方法
  - 在 `cli/internal/client/client.go` 添加 `GetBinary(path string, query map[string]string) ([]byte, error)`
  - 使用 resty 的 `SetDoNotParseResponse(true)` 获取原始字节流
  - 与 `handle()` 一致的错误处理（4xx → ErrInput，5xx → ErrServer，网络错 → ErrNetwork）
  - _需求：需求 5_

- [x] 2. 新增 `cli/internal/cmd/session.go`，实现 `session list` 子命令
  - 注册 `blade session list`
  - 参数：`--from <YYYY-MM-DD>`、`--to <YYYY-MM-DD>`、`--limit`（默认 20）、`--offset`（默认 0）
  - 逻辑：`GET /api/sessions?limit=&offset=`；若指定 `--from/--to` 则 limit 自动提升到 200，在本地过滤 `updated_at`
  - 文本渲染：每条一行，ID 取前 8 位，intent 最多 60 字符，相对时间
  - _需求：需求 1_

- [x] 3. 实现 `session search` 子命令
  - 参数：`<query>`（positional）、`--from`、`--to`、`--limit`（默认 20）
  - 逻辑：`GET /api/sessions?q=<query>&limit=&offset=0`；本地 `--from/--to` 过滤
  - 文本渲染：命中字段（title/content）+ snippet（若有）+ 相对时间；末尾若 `content_match_truncated=true` 输出提示行
  - _需求：需求 2_

- [x] 4. 实现 `session files` 子命令
  - 参数：`<session-id>`（positional）、`--dir`（默认 ""，即根目录）
  - 逻辑：`GET /api/sessions/{id}/ls/{dir}`，返回 `[]fileEntry`
  - 文本渲染：每条一行，name、file/dir 标记、相对时间、tags
  - _需求：需求 3_

- [x] 5. 实现 `session find-file` 子命令
  - 参数：`<pattern>`（positional，glob 语法）、`--from`、`--to`、`--session-limit`（默认 20）
  - 逻辑：先 `GET /api/sessions?limit={session-limit}`（含时间过滤），再对每个 session 调用 `GET /api/sessions/{id}/ls/`，用 `filepath.Match` 对 `entry.Name` 做匹配；收集命中条目
  - 文本渲染：每条一行，`<id[:8]>/<path>  (<intent[:40]>)`
  - _需求：需求 4_

- [x] 6. 实现 `session copy-file` 子命令
  - 参数：`<session-id>`（positional）、`<file-path>`（positional）、`--out <path>`（默认 ""，表示当前目录 + 原文件名）
  - 逻辑：调用 `client.GetBinary("/api/sessions/{id}/files/{file_path}", nil)`；确定目标路径；若目标已存在按 `_1`、`_2` 追加后缀；写文件
  - 成功文本输出：`copied to: <absolute_path>`
  - _需求：需求 5_

- [x] 7. 在 `root.go` 的 `NewRoot()` 中注册 `session` 命令组

- [x] 8. 添加 `relativeTime()` 工具函数（可放在 `session.go` 内或独立 `timeutil.go`）
  - 覆盖：just now / N minutes ago / N hours ago / N days ago / YYYY-MM-DD

- [x] 9. 编写单元测试
  - 文件：`cli/internal/cmd/session_test.go`
  - 覆盖：`relativeTime`、`--from/--to` 过滤逻辑、glob 匹配、copy-file 去重命名逻辑
  - 使用 `httptest.NewServer` mock 后端接口

- [x] 10. 运行构建与测试验证
  - `cd cli && go build ./...`
  - `cd cli && go test ./...`
  - 确认无编译错误、所有测试通过

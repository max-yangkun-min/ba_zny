# 技术设计

## 架构概览

本功能在 Go CLI（`cli/`）内新增 `session` 子命令组，**不修改后端**。

```
blade session list          → GET /api/sessions
blade session search <q>    → GET /api/sessions?q=...
blade session files <id>    → GET /api/sessions/{id}/ls/{dir}
blade session find-file <p> → 遍历 GET /api/sessions/{id}/ls/（本地 glob 过滤）
blade session copy-file <id> <path> → GET /api/sessions/{id}/files/{path} → 写本地磁盘
```

全部复用现有 `client.Client.Get()`，不添加新 HTTP 方法。

## 文件结构

```
cli/
  internal/
    cmd/
      session.go          ← 新增：session 子命令组（list/search/files/find-file/copy-file）
  internal/
    client/
      client.go           ← 现有，只需添加 GetBinary() 方法（下载文件字节流）
```

## API 复用说明

| CLI 子命令 | 后端接口 | 说明 |
|-----------|---------|------|
| `session list` | `GET /api/sessions?limit=&offset=` | 默认模式；`--from/--to` 在客户端过滤 `updated_at` |
| `session search` | `GET /api/sessions?q=&limit=&offset=` | 后端两阶段搜索（title + content JSONL 扫描） |
| `session files` | `GET /api/sessions/{id}/ls/{dir}` | dir 默认为空串（根目录） |
| `session find-file` | 遍历 `GET /api/sessions` + `ls/` | 本地 glob 匹配文件名 |
| `session copy-file` | `GET /api/sessions/{id}/files/{path}` | 后端返回文件字节流 |

## client.go 扩展

新增 `GetBinary()` 方法，返回 `[]byte`，供 `copy-file` 使用：

```go
func (c *Client) GetBinary(path string, query map[string]string) ([]byte, error)
```

内部用 resty 的 `SetDoNotParseResponse(true)` + `Body()` 直接读字节，避免 JSON 解析。

## 数据模型（Go 结构体）

```go
// session.go 内定义

type sessionItem struct {
    ID        string `json:"id"`
    Intent    string `json:"intent"`
    Status    string `json:"status"`
    CreatedAt string `json:"created_at"`
    UpdatedAt string `json:"updated_at"`
}

type sessionListResp struct {
    Items                []sessionItem `json:"items"`
    Total                int           `json:"total"`
    ContentMatchTruncated bool         `json:"content_match_truncated,omitempty"`
}

type searchMatchSnippet struct {
    Role string `json:"role"`
    Text string `json:"text"`
}

type searchMatch struct {
    Field   string              `json:"field"`
    Snippet *searchMatchSnippet `json:"snippet,omitempty"`
}

type sessionSearchItem struct {
    sessionItem
    Match searchMatch `json:"match"`
}

type fileEntry struct {
    Name      string   `json:"name"`
    Path      string   `json:"path"`
    IsDir     bool     `json:"is_dir"`
    CreatedAt float64  `json:"created_at"` // Unix timestamp
    Tags      []string `json:"tags"`
}
```

## 时间过滤实现

- `--from` / `--to` 接收 `YYYY-MM-DD` 格式，解析为当天 00:00:00 UTC（`--from`）和 23:59:59 UTC（`--to`）
- 与 `sessionItem.UpdatedAt` 字段比较（RFC3339 字符串，直接前缀比较即可）
- 当指定了时间范围但 `--limit` 默认 20 时，自动提升 limit 到 200，避免漏掉时间范围内的 session

## 文本渲染规范（token 友好）

**`session list` / `session search` 每条：**
```
<id缩短8位> [<status>] <intent（最多60字符）>
  updated: <相对时间>  [snippet: <text>]
```

**`session files` 每条：**
```
<name>  <file|dir>  <相对时间>  [tags: t1,t2]
```

**`session find-file` 每条：**
```
<id缩短8位>/<file_path>  (<intent缩短40字符>)
```

**`session copy-file` 成功：**
```
copied to: <绝对路径>
```

## 相对时间工具函数

新增 `relativeTime(t time.Time) string`，输出：
- 1 分钟内：`just now`
- < 1 小时：`N minutes ago`
- < 24 小时：`N hours ago`
- < 7 天：`N days ago`
- 否则：RFC3339 日期部分（`YYYY-MM-DD`）

## 测试策略

- 对各命令做 unit test，mock `client.Client`（通过接口或构造时注入 HTTP mock）
- 重点测试：时间过滤逻辑、glob 匹配逻辑、文件去重命名逻辑、相对时间格式化

## 安全考虑

- `copy-file` 写入路径通过 `filepath.Clean()` 规范化，确保不越过工作目录（用 `filepath.IsAbs`  判断 `--out` 参数）
- 输出目录默认当前目录，明确不允许写到 `/tmp`、`/etc` 等以外的绝对路径（除非用户明确指定 `--out` 绝对路径）

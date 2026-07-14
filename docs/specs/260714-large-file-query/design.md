# 技术设计

## 架构概览

迁移保留上游“先摘要、后查询”的核心约束，但按 BA 的边界重新落位：

- `FileToolProvider.Read` 负责阻止大文本直接进入模型上下文，并引导智能体使用 Blade CLI。
- `blade file inspect` 在沙盒内识别文件类型并生成有界概览。
- `blade file query` 在沙盒内执行关键词、JQ 或只读 SQL 查询。
- SQL 查询通过隔离的 Python 子进程调用 DuckDB；DuckDB 固化在默认沙盒镜像中，不经过后端 REST 传输文件。

```mermaid
flowchart LR
    A[智能体 Read] --> B{文本是否超过阈值}
    B -- 否 --> C[现有有行号读取结果]
    B -- 是 --> D[有界提示]
    D --> E[blade file inspect]
    E --> F{文件类型}
    F -- JSON/YAML/TOML --> G[blade file query --filter]
    F -- CSV/TSV/JSONL --> H[blade file query --sql]
    F -- 任意文本 --> I[blade file query --keywords]
```

## 技术栈与选型

- CLI：Go + Cobra，复用现有 `gojq`、`yaml.v3` 和统一 `format.Render`。
- TOML：使用 Python 3.12 标准库 `tomllib` 完成到 JSON 的安全转换，避免给 Go CLI 增加 TOML 依赖。
- 表格 SQL：复用上游 DuckDB 方案，通过 `python3 -I` 隔离子进程执行。
- 沙盒依赖：在 `requirements-sci.txt` 固化 `duckdb`。
- 不新增后端 API：文件留在沙盒本地，减少网络复制、鉴权面和大响应风险。

## 命令设计

### `blade file inspect <file-path>`

返回字段：`ok`、`file_path`、`detected_type`、`total_bytes`、`total_chars`、`total_lines`、结构摘要和有限样例。

### `blade file query <file-path>`

三种互斥模式：

- `--keywords <词>`：可重复，精确且区分大小写。
- `--filter <jq>`：JSON/YAML/TOML。
- `--sql <SELECT>`：CSV/TSV/JSONL，固定表名 `data`。

命令不创建 API client，因此无需后端环境变量。

## 数据库/API 设计

不新增持久化数据库和 HTTP API。DuckDB 使用内存数据库：

1. 先由受控代码把目标文件加载为 `data` 表。
2. 禁止自动安装/加载扩展。
3. 加载完成后关闭外部访问并锁定配置。
4. 校验仅一条 `SELECT`/`WITH` 语句。
5. 最多返回 100 行，子进程设置超时和输出上限。

## 安全考虑

- 仅接受当前工作目录内的相对路径，拒绝绝对路径和 `..`。
- 解析符号链接后的路径必须仍位于当前工作目录内。
- 查询文件必须是普通文件；限制单文件大小。
- JQ、关键词和 SQL 输出统一设上限。
- DuckDB 在隔离子进程中运行，限制超时、内存、临时目录和输出大小，禁用外部访问与扩展。
- SQL 参数不通过 shell 拼接，使用 stdin JSON 传给固定脚本。

## 测试策略

- Go 单元测试覆盖类型识别、概览有界性、关键词查询、JQ 查询、参数互斥、路径逃逸和输出裁剪。
- Python 单元测试覆盖 `Read` 在大文本与小文本下的不同行为。
- DuckDB 集成测试在运行时可用时验证只读 SQL、行数限制和写查询拒绝。
- 运行 `go test ./...`、`go vet ./...`、相关 pytest 与 Ruff。

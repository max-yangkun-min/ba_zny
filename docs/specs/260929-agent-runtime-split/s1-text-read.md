# S1 普通文本分页读取

## 边界与原因

PR #3229 review 4151931525 指出的回退成立。Go `Read` 原先先调用
`read_file(max_bytes=20MiB)`，再分页；旧 Python `Sandbox.read` 先由 provider
UTF-8 `errors="replace"` 解码，按 `splitlines(keepends=True)` 取页，并返回全文
MD5 和总行数。因而大型日志、CSV、JSON 的小页原本可读。

旧 native 也有此契约：`LocalExecutionRuntime` 包装 `Sandbox(provider)`，
`DaemonSandboxProvider.read_file` 不带 `max_bytes`，同样解码后交给 `Sandbox.read`。
这次恢复两条已有路径的分页，不把 sandbox 独有的其他能力复制到 native。

现有 RPC 只有整文件二进制返回，没有范围或校验/总行数接口。增加一个专用
`read_text(path, offset, limit, agent_access)`，复用同一个 blade-cli daemon 文件路径解析、
运行代次检查和鉴权：sandbox 经 TCP，native 经已有 desktop 代理与方法白名单。
不增加通用文件系统框架、shell/Python 子进程、版本握手、兼容 fallback 或新权限。
UTF-8 解码复用官方 x/text 的流式 decoder；CLI 锁 v0.28.0 保留 Go 1.23 最低构建版本，
并验证 standalone v0.28 与 workspace 选用的 v0.30 均符合共享 fixture。
`read_file` 保留二进制/附件调用边界；附件的受限 root 不走此接口。

## 数据与资源语义

- `offset` 为零基，`limit` 为正数；工具入口继续接收一基 offset，默认 limit=2000
- 执行端流式扫描一次常规文件，按 Python 的 Unicode 换行与 UTF-8 replacement
  语义计算总行数、所选页与全文 MD5，保留 CRLF 原始内容用于 checksum
- 逐行展示沿用 2000 字符截断；无 Scanner token 上限，不因超长单行失败
- 只保留最多 20000 个带行号的展示字符；超过后只返回 1200 字符样例
- RPC 返回 `content`、完整展示页 `content_chars`、`total_lines`、`checksum`。
  runner 添加分页说明/checksum，再以全部 Unicode 字符数判断 20000 字符 guidance；
  因此小页依旧返回正文，越界 offset 依旧返回全文校验信息
- 内存和传输量由展示预算决定；为了保留全文 MD5/行数，磁盘扫描时间仍随文件大小增长
- 旧 daemon 不认识 `read_text` 时明确返回 `unknown method: read_text`；须更新同一
  blade-cli helper 后使用新 runner，不隐式回退到全量文件传输

## 验证

共享 fixture `ba/internal/runner/tools/testdata/text_read_contract.json` 同时由旧 Python
`Sandbox.read` / Read 格式器、新 daemon 扫描器、新 runner 格式器消费。涵盖空文件、
无末尾 newline、CRLF、Unicode 换行、空行、offset 越界、长 Unicode 行、非法 UTF-8、
小页、大文件 guidance、checksum 导致跨过阈值。大样本使用重复次数减少 fixture 体积。

`TestTextReadLargeFileBoundedRPC` 创建 23,040,000 字节真实 CSV，经实际 daemon TCP
帧处理器（net.Pipe）请求第 40001–40002 行，校验全文 MD5/45000 行并断言结果 <=2KiB、
累计分配 <2MiB。另有同尺寸无 newline 单行测试，证明无 64KiB token 限制。
两个 execution adapter 均验证只调用一次 read_text；native unknown-method 不触发
read_file fallback。dispatcher 测试阻止文本路径预先做 binary transfer。

Windows 只做交叉编译验证，不声称实机 I/O 验收。本地环境禁止创建 AF_UNIX socket
（EPERM），该既有监听测试未通过；完整 daemon 包留待正常 CI/授权运行环境验收。

本地复核结果：13 项 Python 测试、tools/execution 整包及 race 通过；CLI standalone
（`GOWORK=off`、x/text v0.28）和 workspace（v0.30）的 daemon 包除上述 AF_UNIX
监听项外通过。Windows amd64 daemon 测试二进制交叉编译通过。23MB 小页 standalone
benchmark 为约 94.86 MB/s、80,666 B/op、32 allocs/op；TCP 帧处理器测试中的小页
result 为 1,141 字节，含两端协议处理的累计分配约 114KiB。

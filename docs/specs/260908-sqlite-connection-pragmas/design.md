# Go SQLite 重连配置（#2433）

## 已证实问题

Python 的 SQLAlchemy connect listener 和 `connect_sqlite` 默认配置在每次物理连接创建时执行，未重复修改。
Go 正式数据库入口只有 `ba/internal/db.Open`；其它 `sql.Open("sqlite", ...)` 命中均为测试。
Go 原实现仅在启动时对 sql.DB 执行配置，`SetMaxOpenConns(1)` 限制同时连接数，不保证该连接永不被替换。
真实临时 SQLite 经 `Conn.Raw` 返回 `driver.ErrBadConn` 强制退休后，后续应用连接实测 synchronous 从 1 回到 2、foreign_keys 从 1 回到 0、busy_timeout 从 5000 回到 0，非法外键插入被接受。

## 方案与边界

锁定驱动 modernc.org/sqlite v1.29.10 的 `newConn` 每次调用 `applyQueryParams`，依次执行重复 `_pragma` 参数。
采用其原生 DSN，按 busy_timeout、WAL、NORMAL、foreign_keys 顺序配置每个新连接。
路径先绝对化并按 file URI 转义，避免目录内 `?`、`#`、`%` 被解释为查询或片段；不直接在原文件名后拼 query。
启动时 Ping 驱动初始化，沿用原配置 busy/locked 重试及 schema 就绪等待；PostgreSQL 路径不变。
不新增全局 driver hook、连接池配置或环境变量，不修改 schema 或持久化档位。

驱动初始化 PRAGMA 使用其内部 context.Background，锁等待上限仍由首个 busy_timeout=5000 保证；启动外层继续检查取消。连接创建期间取消不保证立刻中断驱动初始化，不能据此承诺零延迟取消。

## 验证与剩余范围

真实连接回归覆盖连续两次强制退休、三代连接的全部 PRAGMA 和外键约束，以及含保留字符的目录；验证既有 schema等待、取消和配置错误测试。
这是应用连接漏设的明确修复，不证明线上 WAL 大小或 fsync 等待来自此问题。
生产 WAL 有效帧、checkpoint busy/长读事务及宿主 IO 的同窗归因仍未完成，本 PR 关联 #2433 而不自动关闭。

驱动文档：https://pkg.go.dev/modernc.org/sqlite#Driver.Open 。实现依据也核对了本机 go.mod 锁定版源码的 `newConn` 和 `applyQueryParams`。

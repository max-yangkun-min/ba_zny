# SQLite 查询取消后的连接恢复

关联 #2576；基线 `eb328117b`。

## 问题与选择

HTTP 请求取消沿 `serveList -> Reader.List/Count -> QueryContext` 传入 SQLite。
`modernc.org/sqlite v1.29.10` 在取消与结果集返回交错时丢弃已经创建的 rows，
未 finalize 的 statement 使连接持续处于 interrupted 状态。业务共享连接，
因此列表、详情、历史鉴权和文件入口均可能受影响；这不是连接池等待。

采用上游 `v1.44.3`，包含两个相关修复：

- [ae43dcd](https://gitlab.com/cznic/sqlite/-/commit/ae43dcd06741c9790fb6bfdd7c13fe2075be4871)：取消分支返回错误前关闭已有 rows。
- [f8f5a75](https://gitlab.com/cznic/sqlite/-/commit/f8f5a75094dfb936b21b9b0ac59ea08ae8d7b1fb)：用锁同步 interrupt 与查询退出，避免旧请求的中断误伤后续查询。

该版本还包含 macOS arm64 的 checkptr 修复，可运行本地 race 检查。
不维护驱动 fork，不新增业务层重试、连接重建或配置；保留 HTTP context 取消和
`SetMaxOpenConns(1)`。PostgreSQL 的驱动与业务调用链不变。

驱动要求 Go 1.24，因此同步 ba/go.mod、go.work、两个 Dockerfile 的 Go 构建镜像默认值
以及发布 workflow 的显式覆盖，避免构建过程中临时下载另一版工具链。
这些改动只影响编译，不触发发版或部署。
`go-internal` 间接测试依赖固定为兼容 Go 1.24 的 v1.14.1，避免 tidy 选择要求 Go 1.25 的版本。

## 生命周期与验证

取消发生在查询开始前时返回 context 错误；执行中的取消中断该查询；
已经创建 rows 的取消路径负责关闭 rows。查询退出必须与 interrupt 完成同步，
连接交给下一次查询时不得保留前一次查询的中断或活动 statement。

回归固定一个 `sql.Conn`，并将查询至 rows 关闭的整个周期串行化，模拟生产单连接池的占有语义。
比较底层连接身份，避免驱动丢弃坏连接后测试假通过。取消短查询后，
同一连接的正常查询、Ping 和另一连接的 WAL checkpoint 必须成功。
用原依赖运行同一测试作为负对照；完整 ba 测试、vet、race 与 Linux amd64/arm64
交叉编译覆盖依赖升级影响。独立 80 万次复现程序用于额外压力验证，不放入 CI。

现场仅有相同驱动版本与症状证据，尚未捕获故障时的原始 SQLite 错误。
本 PR 不宣称已完成现场归因；#2572 负责补日志，#2573 负责健康检查。
现场浏览器刷新验收须在获得部署授权后补充。生产的 502/503 属于独立排查范围。

## 本地证据

- 同一连接回归在旧依赖下连续 3 次失败，均出现 `interrupted (9)`；新依赖连续 20 次通过。
- 取消与重建连接配置测试的 race 检查连续 5 次通过；原连接 Ping 与 WAL checkpoint 均正常。
- 原独立复现程序完成 80 万次尝试，未取消探针及结束后的查询正常。
- Go 1.24.13 下 ba 测试除既有 #2575 外通过，vet、blade_dev license 测试、Linux amd64/arm64 编译通过。
- #2575 的 revision 不匹配在原依赖负对照中同样失败，由独立 PR #2577 修复；本项不改 schema 校验。

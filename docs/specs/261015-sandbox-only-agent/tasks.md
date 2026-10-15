# 实施与验证

关联 issue：#3641。本期作为一个完整 PR 交付。

- [x] 删除前端选择器和默认偏好读取，同步 Web、共享 SDK、Personal Agent 调用。
- [x] 删除 Daemon/native 会话创建、文件、项目、后台任务和原生聊天桥。
- [x] 删除 Go runner Daemon 执行适配与会话专属内部 RPC，保留沙盒执行与远程电脑工具。
- [x] 删除会话/项目运行时绑定表及业务读写，保留数据库历史升级链。
- [x] 完成 Python/Go/SDK/前端回归、schema 与公共 API 检查、生产构建。
- [x] 提交非 draft PR [#3647](https://github.com/blade-hq/blade-agent/pull/3647)，关联 Closes #3641；CI 和 review 在该 PR 跟进。


## 本地验收证据

- Python 串行全量 5755 passed、295 skipped；`ruff check`、`pyright core/src server/src` 通过。根目录写入例外单独补跑通过。
- 串行运行后通过规范化脚本刷新 `.test_durations`；6 分片共 6049 项，加上 1 项串行例外，与默认收集的 6050 项形成精确分区。
- 提交钩子成功编译 74 个受影响的 Python 原生模块。
- Go 服务/历史投影/runner loop、工具和执行协议测试通过；BA/CLI 全包编译、Daemon 测试和 Linux/Windows 交叉编译通过。
- agent-client 654、agent-react 803、Web 1027 项通过；全工作区类型检查、API 报告、类型生成、Biome、浏览器兼容检查、生产构建及首屏依赖门禁通过。
- macOS CLI cmd 的 10 项既有失败在干净 base `4f4608e42` 复现，另记 #3646，不纳入本次功能清理。真实 Docker/远程电脑端到端未执行。

- 追加跨语言进程验证：Go 历史接口与 Socket/SDK 恢复一致、真实 Skill 上传命令投影、turn 定位及加密互操作通过。CI 首轮发现 PG 级联删除测试仍查询已退役绑定表，已删除这两条过时断言；保留其他子表的级联验证。
- Go 完整门禁补查到数据库启动门禁仍指向旧 Alembic head；已同步到 `3641a1b2c3d4`，并执行 `internal/db` 全部现有测试。

- [x] 保留远程电脑窗口采集，改用显式电脑授权；补充沙盒截图读取和跨用户/停用回归验证。

- 窗口采集补验：Python 82 项、CLI capture/远程电脑与完整 Daemon 测试、go vet、Linux/Windows 交叉编译通过；Web 1027 项、类型检查、Biome、类型生成、生产构建与首屏门禁通过。授权回归覆盖跨用户、未关联、停用、已删会话和每帧一条 SQL；300 次本机 SQLite 离线程授权平均 0.141 ms，p95 0.153 ms（不代表生产 PG 延迟）。默认收集 6051 项，6050 项并行与 1 项串行形成精确分区。未访问真实用户电脑屏幕。

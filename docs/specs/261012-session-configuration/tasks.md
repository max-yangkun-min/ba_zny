# 实施与验收

- [x] 统一公开 API、持锁提交、版本查询与部分失败回滚。
- [x] 方案/技能保留、跨 worker 缓存与下一轮 Context 生效。
- [x] TypeScript/Python SDK 和 API 更新语义文档。
- [x] 本地组合验收、lint/typecheck 与原生编译。
- [ ] PR 与线上 review/CI 闭环。

以上共同形成一个完整交付 PR，Closes #3478；不关闭 #3473 或 personal-agent#2。

## 本地证据

| 检查 | 结果 |
| --- | --- |
| 配置升级、会话、压缩 Context、内部 runner、公开路由、Python SDK 相关 pytest | 287 passed，1 skipped |
| 最后文件保护与跨 worker 缓存复查：配置升级及会话 pytest | 69 passed，1 skipped |
| `tests/test_session_configuration_public.py --run-process` | 1 passed；真实公开 Go 网关 → Python maintenance → SQL/文件提交，Python SDK 查询、升级、重试；历史字节不变 |
| Go server/context/loop/sessionmcp/sessions | 全部通过；实际模型 HTTP 请求验证新 Context 追加覆盖且旧消息完整前缀不变（非空/空角色 × 已压缩/未压缩），摘要保留；真实 MCP HTTP 服务验证 eager 定义增删、新增工具、新旧 session 一致、地址更换、白名单收紧、来源删除 |
| agent-client Vitest | 644 passed，2 skipped |
| agent-client typecheck、生成类型校验 | 通过 |
| Python ruff、core/server pyright | 通过，pyright 0 errors |
| Python 原生扩展全量编译 | 537 模块通过 |
| 测试时长基线与分片校验 | 通过；7365 tests 覆盖 6 shards，另 1 串行用例 |

测试默认离线；公开链路用真实本地进程，MCP 与模型使用本地协议服务。未部署 PA 或真实 Docker 沙盒；PA 业务适配由 personal-agent#2 验收。新增同步文件/SQL 操作在线程执行，阻塞 SQL 的事件测试证明升级期间 event loop 仍可调度。

同步主分支后补验：Go sessionmcp/server 通过（含 eager 定义）；公开进程测试 1 passed；配置升级/路由/Hub 可见性 70 passed。升级解析携带当前用户凭据，私有方案不可见时拒绝且不改配置。

线上 review P1 修复：Go MCP 读端与 Python 提交/回滚、凭据轮换、目录刷新共享会话文件锁。并发 admission 测试验证提交中不能读取新 URL + 旧 token；Go sessionmcp/server race 检查通过。

线上 review P1 修复：正式方案仅更新角色时复用创建的用户角色白名单校验；回归验证未授权角色 403 且其他配置不提交，授权后升级成功（配置测试 8 passed）。

线上 review 后补验：refresh 的来源快照校验防止旧发现结果覆盖新目录；正式方案角色白名单 SQL 查询移到线程。配置/MCP/创建测试 33 passed，公开 SDK→Go→Python 进程测试 1 passed；事件测试验证正式角色查询不阻塞 event loop。

准入竞态修复：配置标记在 Go PrepareRun 前与持 writer 的 StartClaim callback 中核对，过期准备保留 pending、不执行工具/模型、不写 start；提交和回滚两种回归通过。跨 worker 在提交中等待、SQL 失败后读取旧角色的回归通过；Go loop/runner/sessionmcp/sessions/server、定向 race 和 Windows 编译通过。

Solution 读者与提交复用会话 Skill 锁，配置 GET 保持同一锁顺序。会话/配置 80 passed、1 skipped；缓存读本地测量增加约 0.192 ms/次，阻塞读者不阻塞 event loop。

同步 #3484/#3489：允许分组内自定义方案升级，退役模板分支删除；内置方案不固化快照，切换/角色升级后仍读取新镜像版本。配置、会话、分组和公开 SDK 进程测试 89 passed，1 skipped；core/server pyright 与 SDK typecheck 通过。

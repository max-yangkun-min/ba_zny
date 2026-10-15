# 验证记录

> 此方案已由 #3626 的 PA 定时任务设计替代。BA 调度与专属工作台直接退役，不迁移旧任务。
日期：2026-10-15，macOS arm64。本期不做重启、升级或停机验收。

| 范围 | 证据与结果 |
| --- | --- |
| 任务、调度、API、会话、搜索、提示词、Solution 与 SQLite 迁移 | 相关回归组合 213 passed / 2 skipped。新增 Context 注册表遗漏修复后，提示词、调度及串行根目录用例再验证 40 passed |
| Python 全量默认回归 | 首轮 6941 passed / 377 skipped / 3 failed，129 秒；其中本次 Context 注册表预期已修复并定向复验。其余两项在主目录基线也复现，见 #3605（macOS `/etc` 符号链接与复制 `/bin/sleep` 后 SIGKILL），未混入本 PR 修复（在主目录再次运行得到 2 failed in 0.36s） |
| PostgreSQL | 隔离 `postgres:16-alpine`，`BLADE_AGENT_TEST_PG_URL=… pytest -n 0 tests/test_pg_portability.py`：35 passed，29.75 秒；测试容器随后清理 |
| Go | `go test ./internal/host/sessions ./internal/host/lazytools ./internal/runner/tools ./internal/server` 通过；归属与普通列表／搜索隔离用例追加后 sessions、tools、server 再次通过 |
| 静态检查 | 全量 Python Ruff；core/server Pyright 0 errors；Web 与 agent-client typecheck；改动 UI Biome lint；SDK 公共面与生成类型检查通过 |
| 生产构建 | `pnpm --filter @agent/web build` 成功；首屏递归静态依赖检查通过，工作台按需加载，没有取消既有重库分包 |
| Solution | `validate_solution.py …/scheduled_tasks` 通过，v3、角色目录与 manifest 正确 |
| SDK/Web 回归 | agent-client 会话状态／请求取消 6 passed；Web 路由／会话缓存 16 passed |
| 测试分片 | compact durations 检查通过；7322 个并行用例分配到 6 片，无遗漏／重复，另有 1 个串行用例已单独跑过 |
| 真实 BSS | 从 BSS 仓库构建独立服务，在临时 Docker 沙盒实际执行 Bash：退出码 0、退出码 3（含 stderr 合并输出）、超时均通过；临时容器和服务均清理 |
| 浏览器 | 生产构建＋合成 API 数据，真实 Chrome：Solution 工作台、脚本默认折叠／展开、停止／恢复、删除保留历史、390px 无横向溢出通过 |
| Python event loop | 真实 SQLite 存储与 Scheduler，100 项同时到期、异步合成脚本等待：tick 150.63 ms，等待期间已派发 100 项；5 ms 心跳额外延迟 p95 0.97 ms、最大 7.47 ms |

轻量本地证据：`~/artifacts/3535-ui/{desktop,mobile}.png`、`3535-ui/result.json`、`3535-performance.json`。真实 BSS 的配置、二进制、日志、脚本与结果保存在 `~/large-artifacts/3535-live/`，不复制进 artifacts。

## 验证限制

- BSS 验证使用真实生命周期、Bash 和 RPC；省略无关的 BA CLI／浏览器资产启动层，没有模拟命令执行。
- 浏览器管理 API 使用合成数据，因此截图和操作验证不替代真实模型从自然语言决定工具参数的验收。后端 API、快照、归属与条件唤醒另有回归覆盖。
- 未做真实模型连续无人值守运行或等待七天；到期／续开和重叠语义用受控时间与事件验证。
- BSS Start/Attach 无 file-daemon 路径在超时测试中出现既有 `Signal: no such process` 警告；任务仍取得真实超时结果。定时任务不承诺超时前产生的业务副作用被回滚，不增加整任务自动重试。

执行保留输出沿用 Bash 的 100 KiB 预算，超出时显示截断标记；超时默认 120 秒，不新增配置项。

BSS 验证还复现了原生 Start/Attach 丢失 stderr，已单独记录为 blade-hq/blade-sandbox-service#11；本项按合并输出约定使用 `2>&1`。

## Review 补充验证

- 最新真实 BSS＋Docker 验证：5 MB 输出的脚本返回 102401 字节且退出码仍为 3；持续输出 yes 超时也只返回 102401 字节、timed_out=true。见 `~/large-artifacts/3535-live/bounded-smoke.py` 与 result.json。原有 Signal no such process 警告仍存在，不影响本次超时结果验证。
- 实际 /api/sessions 创建 scheduled_tasks 工作台、SDK builtin ref 序列化、历史分页和跨用户查询验证通过。生产 Chrome 再验历史翻页、折叠、启停、删除与手机布局通过。

# server 层 async 路径上的同步 DB 与文件遍历

Issue: #2055、#2785（卡点二）；Related to #2424

## 背景

每个 worker 是单进程单事件循环。`async def` 里的同步调用会让该 worker 上所有并发
请求、WebSocket 推送和 agent 调度一起停摆。

#2911（`docs/specs/260921-host-async-sync-io/`）按同一口径清理过 `host/`，但那轮
15 个文件全在 `host/src/`，`server/src` 命中 0 个。#2055 更早用 AST 扫过
`server/routes/`，也只覆盖了 `routes/` 一层。本次把范围拉到整个 `server` 包。

## 关于《异步阻塞问题定位报告》

本次改动采信该报告 §3.2 的调用点清单（逐条核过行号，静态事实），**不采信 §2 的
量化和 §3.1 的根因排序**。三处问题：

1. §2.1 把 pprof 的累计值当成了一次阻塞时长。"15.82s 独占事件循环"实为 55 分钟
   窗口内跨全部 worker 的同栈累计 CPU（按报告自己的 9979 样本 / 401.78s 口径，
   约 394 个样本的和）。
2. profile 类型是 `process_cpu`，量的是 CPU 不是阻塞。socket 等待、`SELECT 1`
   往返、stat 等待都是 off-CPU，在这份 profile 里基本不出现——而 §3.1 恰恰用它
   把 `pool_pre_ping` 的同步 `SELECT 1` 定为根因，全文没给这一项任何实测数字。
3. §2.3「阻塞 100% 在非请求路径」依据是"栈里没有 blade_agent 帧"，但正式镜像把
   blade_agent 编译成原生扩展，这些帧本来就展不开（报告自己在引用 #2785 时写过
   这一点）。该结论与 §3.2 把中间件标成"最高频"互相矛盾。

因此本次按「这段代码在不在 async 里、会不会随规模变慢」判定，不按报告的热点排序
定优先级。`pool_pre_ping` 不动：它的开销只在同步调用跑在事件循环上时才伤人，调用
点搬进线程池后它已不在循环上；关掉它换 `pool_recycle` 会引入"拿到断连旧连接"的新
失败模式，且需要 PG 侧 idle timeout 的实测，与本次不是一件事。

## 改动

### 一、会话归属查询（报告 A/D/E/F，#2785 卡点二）

`SessionServiceRouteStore.target_for_session()` 是同步 SQLAlchemy，挂在
`/api/sessions/*` 中间件和多个 socket handler 上。#2787 已经给它加了 300 秒正向
缓存，但缓存未命中那一次仍然在事件循环上查库（直连 PG 实测 p50 1.67ms）。

新增 `target_for_session_async()`：

```python
cached = self.cache.get(session_id)
if cached is not None:
    return cached
return await asyncio.to_thread(self.target_for_session, session_id)
```

**命中缓存时不进线程池**——命中是一次 dict 取值，为它换一次线程往返反而更慢，还
多一次事件循环唤醒，而真实流量里绝大多数请求都命中。

同步版本保留，给同步上下文用（FastAPI 的同步 `def` 路由已由框架放进线程池）。
判据写进了 docstring：`async def` 里一律用 async 版。

改到的调用点：`session_route_proxy.proxy_if_remote`、`socketio_handlers` 的
`_session_owner_service_url` / `_is_session_owned_by_current_service`（连带
`socketio_queue_handlers`、`socketio_chat_handlers` 的 4 个调用点）、
`routes/chat_groups._delete_chat_group_locked`（顺带把 `current_service_url_from_env()`
提出循环）。

### 二、原生对话分发路径上的两处同步查库（报告 G）

`socketio_chat_handlers` 派发每一轮原生对话前会做
`get_session_runtime_index().get_including_closed()`（同步查 `session_runtime` 表）
和 `resolver(session_id)`（`SessionComputerStore.links()`，报告 §2.1 那条栈的来源）。
两处都走 `asyncio.to_thread`。`host/orchestrator/chat.py` 早就是这么调 resolver 的，
只有这条 socket 路径漏了。

### 三、文件系统遍历（#2055）

按「抽成同步函数 + `await asyncio.to_thread(...)`」统一处理：

| 位置 | 调用 | 说明 |
|---|---|---|
| `routes/agent_board.list_dir` | `iterdir` + 每项 `is_dir` | `/ls/` 文件树 |
| `routes/agent_board.list_workspace_dirs` | `iterdir` + 每项 `resolve` | 导出选择器；顺带把 `user_home.resolve()` 提出循环 |
| `routes/agent_board_git.list_project_dir` | `iterdir` | |
| `routes/skill_data._build_skill_zip` | `rglob("*")` + DEFLATE | 递归全树，#2055 标为风险最高 |
| `browser/routes.download_extension` | `rglob("*")` + DEFLATE | 同上，#2055 未覆盖到 |
| `routes/_daemon_session_assets._sync_directory` | `rglob("*")` + 每文件 `stat` ×2 | 遍历与 stat 先在线程里走完，循环体只剩 await；顺带去掉重复 stat |
| `routes/_agent_board_runtime.sync_repo_to_dir` | `mkdir`/`is_dir`/`iterdir`、`rmtree` | 三个 syscall 合成一次线程往返 |
| `operations_analytics_runner` | `rmtree` ×2 | |

#2055 原清单里的 `sessions_files.list_dir` 已切 Go（`routes/go_schema.py` 是 404
桩），Python 侧不跑，不在本次范围。报告 C 项实际指的是 `preview_as_pdf`，已改：
`daemon_session_files()`（同步查两张表）进线程池，路径校验与转换缓存查找合成一次
线程往返。同文件的 `preview_sqlite` 不用改——它定义成同步 `def`，FastAPI 自己会
放进线程池，是这条约定的现成正例。

### 四、把规则钉住

`tests/test_server_async_blocking_scan.py` 对整个 `server` 包做 AST 扫描：`async def`
的函数体里出现 `iterdir` / `rglob` / `glob` / `walk` / `listdir` / `scandir` /
`copytree` / `rmtree` 即失败，出现在 `to_thread` / `run_in_executor` /
`run_in_threadpool` 里不算。嵌套 `def` / `lambda` 不下钻——那正是推荐的修法。

**没有白名单。** #2055 那轮扫描抓出 5 处、本轮扩到全包又抓出 4 处，说明靠人眼
review 挡不住；留白名单只会被后来的人继续往里加。另有一个反向用例验证扫描器本身
仍会报警，避免它在某次重构后静默退化成空操作。

## 本次不做什么

- **不动 `db.py` 的 `pool_pre_ping`**，理由见上。
- **不改 `search_index_runtime._session_allowed_here` 和 `deps._search_session_allowed`
  （报告 H）**。它们在 `_request_is_valid` 里，而 `_request_is_valid` 同时被同步的
  `request()` 和 async 路径调用，改成 async 要动整条带 `shield` 的持久标记状态机，
  风险与收益不成比例；这条路径是检索索引的重建调度，不在每请求链路上，且同样吃
  #2787 的缓存。需要说明的是它比报告写的更重：那里还叠了
  `SessionRuntimeIndex.get()` 和 `AgentBoardStore.get_by_session()` 两次无缓存的
  同步查库，该单独处理。
- **不改 `routes/_agent_board_task_runs.recover_task_runs`**。它确实在 async 里同步
  查库，但整个函数体全是同步 store 调用，只包这一处等于没改；它是启动/daemon 重连
  时跑一次的恢复路径，应该整体处理。
- **不改 `_daemon_session_assets.sync_session_skills_to_daemon` 的同步查库**，同上，
  属于 daemon 资产同步路径的整体问题。
- 不碰 Socket.IO 帧压缩（#2436）、不碰多 worker 分流（#2756）。

## 验收

- `tests/test_server_async_blocking_scan.py` 通过，且反向用例证明扫描器仍会报警
- 现有 session 路由、socket handler、chat group、daemon 资产同步、agent board 的
  测试全绿
- 采样口径：`/api/sessions/*` 与 socket 事件路径上，事件循环采样里不再出现挂在
  `middleware/base.py` 下的 `psycopg wait`

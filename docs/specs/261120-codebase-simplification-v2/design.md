# 二期全栈去过度设计、热路径乒乓拔除与死代码清理方案

关联 Issue：[#4665](https://github.com/blade-hq/blade-agent/issues/4665)、[#4654](https://github.com/blade-hq/blade-agent/issues/4654)
前置关联：[#4647](https://github.com/blade-hq/blade-agent/issues/4647)（PR [#4648](https://github.com/blade-hq/blade-agent/pull/4648)）
设计基线：`7bc4e8a5ef`（`main`）
交付组织：**同一分支 `refactor/codebase-simplification-v2`，按模块正交原子提交累积，汇总为 1 个整体 PR 交付**（组织智能体 `OA ↔ PA` 工作台接入契约与 `#4574` 已通过独立先行 PR [#4666](https://github.com/blade-hq/blade-agent/pull/4666) 收口）。

---

## 1. 核心约束与平台不变量

延续一期 `#4648` 的反过度设计铁律：
1. **只做减法、直连与线程卸载**：严禁新建任何数据库表、状态枚举列、内部 RPC、兼容双写或环境变量。
2. **单次执行（run）固定 `SystemPrompt`**：单轮工具循环期间保持 `PrepareRun` 生成的 `system` 消息不可变，不在循环中途重算或改写 `messages[0]`（保护上游大模型 Prefix / KV Cache 并消除每步跨进程乒乓）；运行期动态变化统一通过既有的 `ContextProjector` 增量注入（同步写入根 `CLAUDE.md`）。
3. **严禁在慢网络或大文件 IO 期间持数据库事务或跨用户全局锁**，严禁阻塞 Python asyncio 事件循环。
4. **完整守住平台不变量**：PA 主链路 `#4132` I1–I5、流式与历史投影一致、公开 `GET /api/version` 免鉴权、SDK 兼容不加任何版本校验、生产构建首屏静态依赖门禁。

```mermaid
flowchart TB
  subgraph Before["简化前：残留乒乓、全局锁、首屏泄漏与旧运行时化石"]
    direction LR
    B1["Go↔Python: 每步回调重算 SystemPrompt + 反调 18021<br/>liveModel 前后同步刷 SQL + 侧栏 62 次 SQL"]
    B2["锁与主循环: memoryMu 全局锁 10 分钟 LLM<br/>mem0 / llm-attempt 事务内慢 IO + PAT 3 次同步查库"]
    B3["Web/SDK: 17 行思考组件拉入 500KB+ streamdown/katex<br/>3 处关闭弹窗泄漏重库 + 5s 空转轮询"]
    B4["PA/遗留代码: 改规则重传 16 文件 + 启动拉全量终态 Worker<br/>Python ~5400 行与 TA ~7400 行零调用死代码"]
  end

  subgraph After["简化后：单轮固定提示词 + 无状态投影 + 按需拆包"]
    direction LR
    A1["单轮固定 SystemPrompt + Pub/Sub 驱动模型切换<br/>侧栏复用列表行与批量查询 + 控制台空闲休眠"]
    A2["按用户分片记忆锁 + 事务外向量库与落盘<br/>PAT 单次线程查表 + 电脑连接走持久历史无状态投影"]
    A3["思考块回退轻量 MarkdownContent 踢出重库<br/>表单/MCP App/预览/Sentry 按需加载 + 首屏门禁锁死"]
    A4["PA 停写退役 work_records + 终态跳过主动拉取<br/>净删 ~1.7 万行零调用代码 + 提示词与 SKILL.md 收敛"]
  end

  Before ==> After
```

---

## 2. 四个正交实施切片设计

### 切片 1：Python 旧运行时清理、事件循环解阻塞、无状态 Context 与技能提示词治理
- **净删零生产调用旧运行时代码（净减约 5,400 行生产代码及对应孤岛单测）**：
  - 移除 `server/bridge.py` 中已无生产调用的 `SocketBridge` 及流式投影节流器（保留房间名与广播辅助函数，回放继续使用 `ReplayPlaybackObserver`）；
  - 删除 `host/sessions/compaction/{compactor,archive,summarizer,cut_point}.py`（保留 `estimate_tokens` 与 `CompactionSkipped`）、`host/orchestrator/plan_progress.py`、R4 前遗留的 `_engine_memory.py` 与旧会话标题生成方法、`core/runtime/response_patches/`、不可达的 Python Socket.IO 队列事件处理器（保留 `socket_schemas` 与仍在使用的队列服务方法）及 `fork.py` 死执行分支。
- **解除数据库事务慢 IO、事件循环阻塞与 PG 首次插入误判（`#4654`）**：
  - `runner_finalization.py:drain_memory_indexes`：将 `service.index_memory` 与 `delete_memory_index` 移出数据库事务外执行，以短事务 CAS 更新 `memories.mem0_id` 与清理记录，失败自动回滚孤儿向量；
  - `api_key_middleware.py`：将每条 `sk-blade-v3-*` 请求的 3 次主循环同步 SQL 合并为稳态 1 次 `asyncio.to_thread` 查询，`run_flush_loop` 同样移入线程；
  - `computer_transfers.py`（分片写入与最大 2GB 文件校验）、`agent_board.py:create_project`（改用 `get_registry_pat_for_user_async`）、`sessions.py:resume_session_rest`（按 `session_id` 直接关联看板而非全表遍历所有项目）、`app_publish.py`、`session_message_queue.py` 全部移出主事件循环；
  - `auth.py:compare_and_set_preference`：改用 `RETURNING` 判定写入结果，修复 PostgreSQL 下 `expected=None` 首次插入成功却返回 `False` 的缺陷（Closes `#4654`）。
- **多 Worker 无状态化与共享清理单点守卫**：
  - `deps.py`：移除 `_connected_computer_snapshots` 等 4 个进程内可变缓存字典，由当前连接状态直接生成确定性内容交由持久历史驱动的 `ContextProjector` 计算增删差异，修复多 Worker 轮询下电脑断开静默漏报；`internal_runner.py:prepare_run` 复用同次请求的 `resolved_input` 与 `registry_token`；
  - `app.py`：为临时归档、运营分析残留会话、埋点与资产等共享清理任务补齐 `is_daemon_worker()` 守卫与线程卸载，非 mock 模式下不再启动空转的 `_run_pat_ensure_loop`。
- **技能校验器对齐、基础提示词去矛盾与 `SKILL.md` 瘦身**：
  - `_plan_skill_validators.py` 对齐 Go `skill_md.go`（仅校验合法 YAML frontmatter 与带行号 20,000 字符上限，移除反向拦截的 Mermaid 英文双引号禁令与强制章节门禁）；
  - `prompt.py` 消除“多步技能每步派生子智能体”与“顺序任务不拆子智能体”的自相矛盾；
  - `deploy/SKILL.md`（19,762 → 12,145 字符）与 `pocketbase/SKILL.md`（18,381 → 12,864 字符）抽离参考细则远离 20,000 字符截断线；修正 `diagram-design`（`platform:ui/show`）与 `资源调度入口`（`mcp2cli` 及 18 处脚本 lint 错误，使全仓 `uv run ruff check` 零报错）。

### 切片 2：Web / SDK 首屏重包拔除与高频空转轮询清理
- **首屏重包隔离**：
  - 删除 `ReasoningMarkdown.tsx`、`streamdown-options.ts` 与关联插件，思考折叠块统一回退 `agent-react` 轻量 `MarkdownContent`，将整套 `streamdown` + `katex` 移出 `apps/web` 首屏；
  - 将 `SessionPluginConfigForm`（`@rjsf/*`）、`McpAppCard` / `McpAppFrame`（独立零依赖 `mcp-app-context.ts`，按需加载 `@modelcontextprotocol/ext-apps` + `zod`）、移动端 `MobileFilePreview` 内的 `ReadOnlyPreview`（及 `CsvPreview` / `DiffPreview` 的 `papaparse`、`diff`）改为按需懒加载；
  - 新增 `telemetry-error.ts`，仅在服务端配置 `sentryDsn` 非空时动态加载 `@sentry/react`；在 `web/scripts/check-first-screen-size.mjs` 中将 `streamdown`、`katex`、`@rjsf`、`@modelcontextprotocol/ext-apps`、`papaparse`、`@sentry/react` 加入首屏静态依赖门禁。
- **去轮询与交互修复**：
  - `HomeInput.tsx` 补齐 `!hasAvailableModel` 发送按钮禁用；`SidePanelApp.tsx` 与 `agent-client` `toCreateSessionPayload` 补齐建会话原子传入 `enabled_plugin_ids`；
  - `useBrowserCapability` 仅在具备 `browser.use` 权限时启用且仅在流式运行期轮询；`useModelConfig` 与 SDK `useClientModelCatalog` 设为 `30_000ms` 有效期并移除每实例重复定时器；`runtime-features-store` 对 `navTabs` 做浅比较消除冷启动双发 `/api/profile`；合并 `AppDevPreviewPanel`、`RightPanel`、`TaskRuns`、`UnifiedShell` 窄轨浮层的重复查询；将「浏览器固定网址」归入开发者折叠区并优化非技术用户文案；删除零调用的 `use-global-skill-stats.ts` 与 `step-ranges.ts`。

### 切片 3：Personal Agent `#4646` 后热路径减负与 Trade Advisor 废弃 V1 清理
- **PA 连续性与热路径收敛**：
  - `connector-recovery.ts` 与 `engine.ts`：当 BA 网页端对话先收到飞书补授权工具结果、历史归属尚在接入中时保留待绑定消息，待 `adoptHistory` 补齐 `activity_runs` 后自动完成绑定并在原活动时间线单次落卡；
  - `blade.ts`：移除 `AGENTS.md.j2` 中的空注释 `{# rules revision #}`，增删改规则不再触发方案配置重传；
  - `engine.ts` & `model-settings.ts`：启动时对已处于终态的历史 `worker` 保留状态监听但跳过主动拉取历史与配置同步，模型目录跳过无凭据占位账户；
  - `store.ts`、`work-store.ts`、`watchdog.ts`、`tools.ts`、`web/App.tsx`：浏览器标签页扫描收敛至活跃运行/等待会话，停止向退役 `work_records` 表双写消息/任务/步骤，MCP `tools/call` 复用路由并按需惰性生成 JSON Schema，修正 `worker/AGENTS.md.j2` 邮件连接器表述。
- **Trade Advisor V1 死代码清理**：按静态与动态引用图删除 `apps/trade-advisor/src/` 下 34 个完全不可达的旧前端文件（净删 7,401 行），保留在用页面与测试引用模块。

### 切片 4：Go 运行时热路径乒乓拔除、侧栏查询收敛与全局锁解除
- **单轮固定 `SystemPrompt` 与 `liveModel` 事件驱动**：
  - 删除 `ba/internal/runner/loop/run_step.go` 中每步回调 Python `RenderSystemSections` 的逻辑，并在 `CLAUDE.md` 明确写入单次 run 固定 `SystemPrompt`、动态变化走 `ContextProjector` 的规则；
  - `live_model.go` 在 Redis `runner:model-changed` 订阅确认后仅按通知刷新，移除每次模型调用前 `>=1s` 与调用结束后的同步 SQL 轮询（无 Redis 时保留轮询兜底）。
- **侧栏列表查询收敛与搜索过滤下推**：
  - `session_handlers.go` 列表接口直接复用 `List` 已读取的 `Session` 行，每页只查 1 次 `UserPorts` 并按页批量查询 `ProjectWorkspaces`，`ReadEnableThinking` 仅检查历史文件首行（`<=8 KiB`）；侧栏正文搜索保留全分支契约；全局搜索将定时与看板会话过滤下推至 SQL 并在仅追加非索引注释时更新 `history_signature` 中的文件尺寸与时间戳。
- **解除跨用户全局锁、事务内文件写入与空闲空转**：
  - `finalization.go` 将进程级单把 `memoryMu` 改为 64 槽按用户分片锁，PostgreSQL 下跳过进程级全局 `applyMu`（依赖既有行锁）；
  - `payloads/store.go` 将数 MB 请求体写盘与 JSON 解析移至数据库事务外；`run_prepare.go` 移除恢复前冗余 `ModelChoice`、非空历史锁内重复 `ValidateSession` 并将 `snapshotFiles` 移出 `StartClaim` 回调；
  - `sessionconsole` 超过 2 分钟无访问时暂停每 5 秒全盘/全表/Redis 扫描，读请求过期时按需刷新；`runtime_config.go` 合并 5 次启动配置查询，`modelScope` 仅按 `userID` 寻址（保持入队校验走缓存 `Payload` 不阻塞发消息）并在写入时清理超期缓存行；删除 `useLocalAuthChain` 死分支、反射投影包装器与 `BasicHistoryProjector`。

---

## 3. 验证记录

| 范围 | 执行命令与结果 |
| --- | --- |
| Python 与 Skills | `uv run ruff check`（全仓退出 0）、`bash scripts/update_python_routes_export.sh --check`、`uv run python scripts/compact_test_durations.py --check`、`uv run python scripts/check_test_shards.py` 均退出 0；定向 pytest 1,695 项通过，进程契约 44 项通过，本地 PostgreSQL 17 CAS 与事务外记忆索引回归 48 项通过。 |
| Go 网关、Runner 与 Host | 在 `ba/` 执行 `go vet ./...` 与 `go test -race ./internal/runner/... ./internal/host/... ./internal/server/... ./internal/auth/...`（含本地 PostgreSQL 17 用例），34 个测试包全部通过。 |
| Web、SDK 与浏览器扩展 | 在 `web/` 执行 `pnpm lint`、`pnpm typecheck`、`pnpm api:check`、`pnpm --filter @blade-hq/agent-client gen:types:check`、`pnpm --filter web build`、`node scripts/check-first-screen-size.mjs`，全部退出 0（首屏静态闭包 3.72 MB，确认不含 `streamdown`、`katex`、`@rjsf`、`@modelcontextprotocol/ext-apps`、`papaparse`、`@sentry`）；Web / `agent-react` / `agent-client` 及 `browser-extension` 构建与单测通过。 |
| PA 与 Trade Advisor | `pnpm --filter personal-agent exec tsc --noEmit` 与 PA 全量 607 项单测通过，真实路径 I1–I5 连续性回归 3 项通过；`pnpm --filter trade-advisor typecheck`、`build`、`test`（142 项 Node + 100 项 Python）全部通过。 |

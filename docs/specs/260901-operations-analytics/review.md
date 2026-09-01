# 对抗性审查结论

## 事实错误（逐条）

### 1. `ToolResult.is_error` 的落盘描述不准确

- 设计写法：`ToolResult.is_error` 只进实时事件流，不写 JSONL；因此只能解析结果内容。
- 实际：普通运行时工具消息在 `core/runtime/loop.py` 组装成 `role=tool` 后落盘，既不保留 `ToolResult.is_error`，也通常没有 `_error`；但 `fork_resume.py` 等路径写入 `kind=tool_result` 时会把 `data.is_error` 持久化。Bash provider 同时把 `exit_code`、`timed_out` 写入结果 JSON，并在运行时把非零退出设为错误。
- 影响：原文“从不写 JSONL”过于绝对，但普通路径确实丢失该字段；结论“不能只依赖 `is_error`”仍然正确。分析器必须读取结果 JSON，并处理少数 `data.is_error` 记录；否则会漏掉 Bash 非零退出，或把分支合成的工具结果判错。

### 2. `tool_status_from_result()` 的事实和影响被说过头

- 设计写法：该函数只认前两种错误，会把实测 1210 次 Bash 非零退出全部判成成功。
- 实际：函数确实只解析顶层 `error` 和嵌套 `result.error`，不会检查 `exit_code`/`timed_out`；但“1210 次全部被该函数判成功”是对调用链的推断，不是函数本身可证明的事实。历史投影路径还会优先使用持久化 `_error`/`data.is_error`。
- 影响：不能把投影函数行为当作生产失败统计的唯一证据；应以原始历史记录逐条解析并保留证据来源。

### 3. `sessions.last_sequence` 不能作为增量判据

- 设计写法：分析结果保存 `last_sequence`，与 `sessions.last_sequence` 不同就重算；这是唯一判据。
- 实际：`SessionIndex.next_sequence()` 只在 `ProjectionBuilder` 申请显示序号时触发，并按 512 个一块预留 `last_sequence`。直接 `JsonlHistoryStore.append()`、`append_annotation()`、rewind marker、分支切换、压缩重写不会因此递增；块预留还会制造未使用序号空洞。会话历史文件的追加、重写以及外置 tool-results 文件都可能改变分析输入而不反映在该列。
- 影响：会漏算新增/改写历史，也可能因预留空洞产生无意义重算。必须保存历史内容签名、有效分支 tip/链签名，并纳入外置文件签名；对重写和 rewind 做原子快照。

### 4. `SchedulerService` 不能直接照抄

- 设计写法：新增服务“形态照抄” `server/scheduler.py`，60 秒 tick、lifespan task、finally cancel 即可。
- 实际：现有服务面向用户的 `ScheduledTask`，依赖 `list_due()`/`claim_due()` 的 cron 调度；实际文件是 `server/src/blade_agent/server/scheduler.py`，不是文档中省略 `src` 的路径。`has_running_run()` 与 `create_run()` 是分离操作，跨进程存在 check-then-insert 竞态。`mark_running_interrupted()` 会把共享库中所有 running run 一次性标为 interrupted，并非按实例或任务租约恢复。
- 影响：照搬轮询骨架可以，照搬存储/并发语义不行。运营分析需要 DB 原子 acquire（唯一活动 run 或 lease、过期时间、owner），并明确重启只回收自己的租约或可安全接管的租约。

### 5. `_session_allowed_here()` 不是多实例去重

- 设计写法：复用 `search_index_runtime.py:94` 的过滤即可解决多实例重复分析。
- 实际：该函数是搜索索引的 best-effort 过滤；`current_service_url_from_env()` 为空时直接 `True`，这正是单机 SQLite 默认情形。配置 URL 时它只读取已有 `SessionServiceRoute`，没有 claim、租约、版本校验或跨实例互斥。
- 影响：多个进程会同时分析同一会话并重复消耗 LLM。必须在共享 DB 上原子 claim 会话/run；SQLite 单机应明确只允许单实例，或使用文件锁/进程锁并声明边界。

### 6. 大内容外置机制的范围和读取方式不准确

- 设计写法：工具结果超过 10KB 才替换为 `__FILE__:<entry_id>.txt`，正文在 `history/tool-results/`。
- 实际：`JsonlHistoryStore` 的阈值是 10 KiB UTF-8 字节，对 `message`、`context`、`planning_summary`、`compaction` 多种 entry 生效；文件实际位于 `<session>/.blade/history/tool-results/<entry_id>.txt`。`materialize_external=False` 时只返回前缀，不会自动读回。
- 影响：分析器若扫描原始 JSONL，必须显式安全地 materialize 外置文件；不能假定只有工具结果，也不能把前缀当错误文本。外置文件缺失、被重写时必须使签名失效并显式报错。

### 7. `mcp_alias()` 不可逆

- 设计写法：拿当前 Skill 列表反算别名即可尽可能还原 skill 名。
- 实际：别名是 slug（最长 48 字符）加 skill id 的 SHA-1 前 8 位；没有反向编码。只有保存了当时的 skill id/快照并重新计算，才能枚举匹配；当前列表缺失、slug 截断或短摘要碰撞时无法还原。
- 影响：数据库应保存观测到的别名和快照解析状态，UI 明确区分“已还原名称”和“仅别名”，不要把当前列表当历史真相。

### 8. `EngineConfig.fast_profile()` 不能直接用于离线无会话调用

- 设计写法：统一 `fast_profile()` + `OpenAICompatLLMClient`，照抄 memory extraction。
- 实际：默认 `probe_service=True` 会访问 `/models`、探测 backend/context window，甚至可能发工具调用验证请求。Gateway/current_user 模式下，真实路径是 `Engine._get_session_llm()` 注入持久 PAT 与 `X-User-ID`；裸 profile 没有这些凭据，会被 `_validate_current_user_auth()` 拒绝。
- 影响：夜间任务在离线环境会被探测拖慢/阻塞，在默认网关配置下 LLM 归因会系统性失败。应使用固定离线凭据，或按会话解析 PAT 后用 `SessionScopedLLMClient`，并显式 `probe_service=False`；规则部分和待补归因状态必须独立提交。

### 9. PostHog 移除清单不完整且混淆了两套 analytics

- 设计写法：删除 `admin_analytics.py`、`AnalyticsDashboard`、配置字段和 `.env.example` 四个变量，并称影响面已核实；“系统不应残留任何 PostHog 依赖包”。
- 实际：源码还存在 `tests/test_app_analytics.py`、`app_analytics.py`、`app_analytics_store.py`、`app_runtime.py` 及 `services/app_publish.py` 的发布应用访问统计。这些是独立的本地 published-app analytics，不是 PostHog，不能随 PostHog 看板一并删除。前端 `AdminPage.test.tsx` 仍 mock `AnalyticsDashboard`。另外 `host/pyproject.toml` 直接依赖 `mem0ai`，当前 `uv.lock` 中 `mem0ai` 传递依赖 `posthog`；即使删掉 BA 代码，锁文件仍会安装 `posthog`。
- 影响：按清单删除会留下编译/测试引用，或误删发布应用统计；“零 PostHog 包”在不替换 mem0ai 依赖前无法满足。应先决定是否允许传递依赖，若不允许需升级/替换 mem0ai 并重新锁定，不能只删四个 env。

## 设计漏洞（问题、后果、建议）

### 增量与幂等边界

- 问题：按会话先读后删再写，缺少跨进程快照和事务边界；分析期间会话可继续追加，旧快照结果可能覆盖新结果。
- 后果：漏记录、重复 LLM、结果表半新半旧；run 重启后无法判断哪些会话已安全提交。
- 建议：为每轮保存历史签名/有效 tip，原子 claim 后读取固定快照；结果写入使用 run/version 条件 upsert，只有输入签名仍匹配才发布；LLM 结果按输入指纹缓存。

### 会话树、rewind、compaction

- 问题：要求“有效分支”但没有定义 branch tip 选取、deprecated/rewind marker、compaction folding、子 loop 合并规则。`all_entries()` 会包含所有节点和 detached annotations，不等于用户当前可见链。
- 后果：被 rewind 的失败被重复计数；compaction 前后重复统计；子智能体结果被漏掉或错误归到 root。
- 建议：复用 `ContextBuilder.build_llm_context_entries(branch_tip=...)` 的折叠语义，同时保留原始 entry id；明确统计当前 active branch 还是所有分支，并为每种选择写不变量。
- 另一个静默风险：`JsonlHistoryStore.load()` 对损坏 JSONL 行只记录 warning 后跳过，外置文件缺失时也返回未 materialize 的前缀；“支持或明确报错”的验收要求不会自动成立。分析批处理必须把损坏行/缺失 blob 记为该会话的可见分析错误，而不是继续产出看似完整的数字。

### 失败指纹归一

- 问题：仅列出“抹路径/时间/端口/哈希”，没有命令解析、语言/locale、截断、外置文件、敏感信息脱敏规则；把退出码放入指纹又可能把同一根因拆开。
- 后果：簇爆炸或错误合并；失败输出可能把 token、URL、用户数据写入样例和 LLM prompt。
- 建议：先保留结构化字段（工具、命令模板、包/目标、错误类型、退出码），再对有限字段做版本化归一；样例默认脱敏/截断，簇键带 normalizer 版本并支持离线重聚类。

### 多实例并发

- 问题：run 记录“先插 running，再检查是否存在”仍是竞态，路由过滤不是锁；单机 SQLite 与共享 PG 的能力不同。
- 后果：双跑、LLM 费用翻倍、互相覆盖结果；一个实例启动还可能把其他实例的 running 标成 interrupted。
- 建议：用 DB 原子 `INSERT ... ON CONFLICT`/租约表，带 owner、heartbeat、expires_at；实例退出只释放自己 owner，过期租约才可接管。

### LLM 失败降级

- 问题：只说“字段留空、下一轮补齐”，没有失败重试上限、退避、永久失败状态、prompt/模型版本和人工重跑入口。
- 后果：每晚重复烧钱或永久卡在“待补”；模型部分成功时标签、簇摘要、绕弯归因不一致。
- 建议：规则结果先提交；LLM 子任务独立状态机（pending/running/succeeded/retryable/permanent_failed），指数退避和最大尝试次数；记录模型/提示版本，支持管理员按簇或会话重试。

### 在线影响与资源隔离

- 问题：串行会话不等于不影响在线；读取 337MB 历史、SQLite 写入和 LLM 请求仍会争用磁盘、连接池、CPU、网络。
- 后果：在线请求尾延迟升高，尤其 compaction/外置内容 materialize 时更明显。
- 建议：单独 worker/进程或明确资源预算，限制每轮字节数、并发和 DB batch；在线请求拥有优先级，所有阻塞 IO 设置超时。

## 过度设计

- 七张表本身并不构成过度设计：运行记录、会话结果、标签多对多关联、能力使用、失败事件与失败簇各有独立生命周期/索引需求。为少一张表把 `ops_session_tag` 塞进 JSON 会牺牲唯一性、合并/删除完整性和按标签下钻，除非明确砍掉这些需求。
- 真正可砍的是展示层的重复结构：依赖安装/网络专项不需要新表，只需失败类别过滤；绕弯“同类归拢”先存结构化 `problem_type`，不要另建聚类表。
- `ops_failure_event` 与 `ops_failure_cluster` 都要求下钻，保留两者有价值；但专项“依赖安装/网络视图”不应再建表，只是分类过滤。
- 失败簇的 LLM 摘要版本应和归一规则版本绑定；不要为了“显著变化”再引入一张变更历史表，先保留当前版本和可重建输入指纹。
- 夜间时间固定为服务器本地 3 点且不提供配置，和多时区/多实例部署冲突；若产品确实固定，应在设计中明确 DST 与错过窗口的补跑规则，而不是隐含假设。

## 拆分建议

现有四块按代码层拆，依赖方向基本合理，但第 2 块过大且第 3、4 块耦合过深。建议改成五个可验收切片：

1. **PostHog 清理**：先做代码/配置/测试引用清单；保留 published-app analytics，处理 mem0ai 传递依赖决策。无运营后台依赖。
2. **历史读取与规则投影**：先实现有效分支快照、外置内容 materialize、失败谓词、能力解析、版本化签名；用真实历史样本验收，暂不接 LLM/HTTP。
3. **持久化与调度租约**：加入最小结果表、原子 run/session claim、重启恢复和幂等发布；在 SQLite 单实例与共享 PG 多实例分别验收。
4. **LLM 增强**：标签注册/复用、失败簇摘要、绕弯归因；每个子任务独立降级和重试，依赖 2、3 的稳定输入与状态。
5. **管理 API/UI**：先展示规则结果和“归因待补”，再接完整下钻；API/类型留在 `web/apps/web/src`，不进入 SDK。

这样切分后，规则投影可以先在无 LLM、无前端时跑通，LLM 不会反过来决定数据模型；PostHog 也不会和新后台共享“analytics”命名而误删现有 published-app 能力。

## 结论：这份设计能不能直接进入开发

不能。当前设计包含会静默漏算、重复分析或无法启动的关键错误：`last_sequence` 判据、伪多实例去重、历史布局/外置文件假设、不可逆 alias 还原、无会话 LLM 鉴权，以及不完整的 PostHog 清理边界。修正后的事实文字已经回写 `requirements.md`/`design.md`；在补齐签名与快照语义、原子租约、LLM 降级状态和 PostHog 传递依赖决策之前，不应进入实现。

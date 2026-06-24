# 技术设计审查结论

## 发现的问题

### 1. 启动期 `reconcile()` 与“端口绑会话”模型冲突，R-02/R-09 未覆盖完整

**问题：** 设计只要求把 `reap_sandbox_orphans(on_reap=port_pool.release)` 改为不释放端口，但现有启动流程还会执行 `port_pool.reconcile(alive_session_ids)`。当前 `reconcile()` 以“活着的容器 session_id”为准释放端口；新方案下容器死亡不等于会话结束，这条逻辑本身应该废弃或改义。

**影响：** 如果保留当前语义，会话仍可能在后端启动对账时被释放端口，破坏“容器回收后端口不变”。如果因为 `read_sandbox_ports()` 改成查同一张 port pool 表而把所有已分配端口的 session 都加入 alive 集合，则 `reconcile()` 会退化为永不释放，删除失败或异常中断留下的端口也清不掉。

**建议修复：** 在设计中明确删除“按活容器释放端口”的 sandbox port reconcile 语义。保留时只能改成“按 sessions 表存在性/删除状态清理无主端口”，不能再按 Docker 存活状态清理。同步修改 `server/src/blade_agent/server/app.py` 启动期和周期任务，以及 `SandboxPortPool.reconcile()` 的命名、测试和行为。

### 2. 端口段迁移会留下旧 30000 段行，池耗尽后仍可能重新分配 30000-30499，R-04 有缺口

**问题：** 现有 `_ensure_schema()` 只 `INSERT OR IGNORE` 新端口行，不删除旧端口行；`allocate()` 查询空闲端口时没有 `host_port BETWEEN start AND end` 过滤。迁移到 21000-25000 后，旧数据库里的 30000-30499 行仍会留在 `sandbox_port_pool` 表内。

**影响：** 21000-25000 被用完后，空闲的 30000-30499 会再次成为候选端口，直接违反“不应该使用 30000-30499”的验收标准。

**建议修复：** `allocate()` 和所有可用端口统计必须限定 `host_port BETWEEN self._host_port_start AND self._host_port_end`。同时补迁移策略：释放或忽略范围外未分配行；范围外已分配行只作为历史兼容读取，不参与新分配。

### 3. R-03 回收设计没有可执行的数据访问边界，且存在事务/锁顺序风险

**问题：** 设计要求 `SandboxPortPool.reclaim_ports_if_needed()` “从 SessionIndex 查询未置顶会话，按 last_sequence 排序”，但 `SandboxPortPool` 当前只持有 db path/connection，不持有 `SessionIndex`。方法签名又写成接收 `pinned_session_ids`，与“从 SessionIndex 查询”矛盾。

**影响：** 实现时容易出现两种坏结果：一是 service 层直接依赖 host 的 `SessionIndex` 内部连接，形成反向耦合；二是在 `allocate()` 的 SQLite 写事务内再调用 SessionIndex 或 `release()`，造成锁顺序不清晰，增加 `database is locked` 风险。

**建议修复：** 设计先定一个边界：要么 `SandboxPortPool` 直接查询同库 `sessions` 表，并在同一个连接/事务内完成候选选择和释放；要么由上层传入 `reclaim_candidates_provider`，`allocate()` 不直接知道 `SessionIndex`。回收算法需明确事务顺序、是否允许跨进程并发、所有候选都置顶时的失败行为。

### 4. R-08 的 hook 方案无法检测被回收前的旧端口

**问题：** 设计里的 `PortChangeNotificationHook` 依赖实例内的 `_last_known_ports`，但 hook 是在 `chat.py` 每次 agent loop 调用前组装的临时对象。端口被回收后，该会话下一轮重新进入 chat 时，新 hook 初始值为 `None`，只会记录当前新端口，不知道旧端口。

**影响：** “端口从 X 变成 Y”的一次性 system reminder 大概率不会出现，R-08 实际不成立。后端重启后这个内存态也必然丢失。

**建议修复：** 在回收并重新分配端口的同一事务里写入待通知记录，例如 `sandbox_port_change_notifications(session_id, old_ports, new_ports, created_at, consumed_at)` 或 session extra。hook 只负责消费并清除该记录。设计中也要明确 hook 注册应独立于 compactor，不能只在启用压缩时存在。

### 5. R-07 的实际提示词落点漏了 `AGENTS.md.j2`，且“保留 container_port/host_port”与需求相悖

**问题：** 设计把改动写在 `prompt_renderer.py` 和 `port_context.py`，但当前 Vibe Coding 模板实际渲染的是 `host/src/blade_agent/host/solutions/builtin/vibe-coding-v2/roles/default/AGENTS.md.j2`，表头仍是“容器内端口 / 用户访问地址”，模板变量仍是 `p.container_port`。同时需求要求 `PortMapping` 不再区分 container_port 和 host_port，设计却保留两个字段，只是让值相同。

**影响：** 即使底层同号映射成功，提示词仍会保留“容器端口”心智模型，没有真正消除内外翻译。后续模板作者也会继续使用旧字段。

**建议修复：** 增加明确的模板改动：端口表只展示 `port` 或 `access_url`，不再展示“容器内端口”。`PortMapping` 可短期保留旧字段作为兼容，但模板上下文应新增首选字段 `port`，并标注旧字段 deprecated。同步更新 `PromptBuilder._normalize_sandbox_ports()` 和相关 prompt 测试。

### 6. `SessionInfo.last_sequence` 变更清单漏了 `SessionIndex._SELECT_COLUMNS` 和搜索路径

**问题：** 设计只列出 `_index_models.py` 和 `_index_serialization.py`，但当前 `row_to_info()` 的入参来自 `SessionIndex._SELECT_COLUMNS`；搜索模块也复用这个 SELECT 列表。只改 dataclass/serializer 不改 SELECT 列，会导致字段拿不到，或者 row 解包长度不一致。

**影响：** 回收排序依赖的 last_sequence 不能稳定进入模型层，相关 list/search/get 路径可能直接运行时报错。

**建议修复：** 把 `host/src/blade_agent/host/sessions/index.py` 和 `host/src/blade_agent/host/sessions/_session_search.py` 纳入变更清单；或者不要把 `last_sequence` 暴露到 `SessionInfo`，回收逻辑直接查询 `sessions(id, is_pinned, last_sequence)`。

### 7. `read_sandbox_ports()` 改查 SQLite 后缺少排序要求

**问题：** 设计中的 SQL 是 `SELECT host_port, container_port FROM sandbox_port_pool WHERE session_id = ?`，没有 `ORDER BY`。

**影响：** 容器端口绑定、提示词端口列表、前端返回值和测试快照会出现非确定顺序；SQLite 当前可能稳定但不保证。

**建议修复：** 固定 `ORDER BY container_port, host_port`；同号映射后也可以 `ORDER BY host_port`，但要在设计中写死。

### 8. 4001 端口全量 bind 探测会明显放大会话创建成本

**问题：** 设计要求 `_detect_unavailable_host_ports()` 保持不变。现有实现每次 `allocate()` 在进入事务和检查已有分配之前，会对整个端口段逐个执行 IPv4/IPv6 bind 探测。端口段从 500 个扩大到 4001 个，且所有会话统一分配后，这个成本会进入每个会话创建路径。

**影响：** 新建会话延迟会上升；并发创建时还会叠加大量短 socket bind。历史上该探测逻辑也导致过测试依赖宿主端口占用状态。

**建议修复：** 先查已有分配，已有则直接返回；新分配时只对候选连续块做懒探测，失败再找下一块。单测继续显式传 `unavailable_host_ports=set()` 保持确定性，并保留单独用例覆盖“跳过不可 bind 端口”。

### 9. 21000-25000 与旧 `vibe_coding` 段重叠的前置条件没有进入设计落地约束

**问题：** 讨论纪要说明 21000-25000 需要配合旧 `vibe_coding` 退役，否则两个分配器可能共享一段端口。requirements 又把 `vibe_coding` 退役列为范围外，design 只说 bind 探测会跳过已占用端口。

**影响：** bind 探测只能跳过“当下已经被监听”的端口，挡不住另一个分配器稍后也选择同一端口。两个端口池并存时仍有运行时竞态。

**建议修复：** 在 design 中把 #980 写成上线前置条件，或增加启动自检/配置断言，确认旧 `vibe_coding` 端口池不会再使用 21000-25000。不要只依赖 bind 探测来解决双分配器问题。

### 10. 变更清单漏了必要测试文件

**问题：** 现有测试直接断言旧行为：`tests/test_sandbox_port_pool.py` 断言 30000→5000 映射和 `reconcile()` 释放 stale session；`tests/test_server_sessions_routes.py` 断言 JSON fallback 和 5000→30020 map；`tests/test_fork_prompt_cwd.py`、`tests/test_orchestrator_prompt.py` 断言旧 PortMapping 字段语义。

**影响：** 按当前设计实现后测试会失败，且缺少对 R-02/R-03/R-08 的关键回归保护。

**建议修复：** 把上述测试纳入任务清单，新增覆盖：同号映射、全类型创建分配 3 个端口、启动 reaper 不释放端口、会话删除释放端口、池耗尽回收跳过 pinned 并按 last_sequence、端口变化通知只出现一次且不进历史。

## 结论

设计方向基本可行，但当前 `design.md` 还不能直接进入实现：R-01/R-04/R-05/R-06 的主链路基本覆盖，R-02/R-03/R-07/R-08/R-09 存在关键缺口。必须先补齐启动对账语义、范围外旧端口处理、回收事务边界、端口变化通知持久标记、模板字段迁移和测试清单，否则实现后仍会出现端口漂移、旧端口复用、通知缺失或 CI 失败。

# 技术设计：运营中心趋势页性能与图表可读性

## 1. 现状与瓶颈

`server/src/blade_agent/server/admin_dashboard/trends.py::collect_trends` 在请求线程里逐项串行执行
6 次 SQL：

| 指标 | 现状实现 | 生产实测（issue #2737） |
| --- | --- | --- |
| `llm_latency` | 把窗口内全部 `duration_ms`（约 75 450 行）拉进 Python，按桶做 2048 条蓄水池抽样后算分位数 | 约 0.69 s，Seq Scan + 表达式排序写临时文件 |
| `active_users` | `llm_call_metrics ⨝ sessions` 的 `COUNT(DISTINCT user_id)`，分桶表达式不可索引 | 约 0.27 s |
| `llm_calls` / `llm_errors` | 同样按不可索引的分桶表达式全表扫描 | 合计约 0.3 s |
| `sessions_created` / `sessions_outcome` | `sessions`（约 4 585 行）按分桶表达式分组 | 合计约 0.1 s |

分桶表达式（北京时间日/周/月）无法用 `idx_llm_call_metrics_finished` 覆盖，因此每次请求都要全表扫描；
`llm_latency` 还要把明细搬到 Python。这三点是延迟与事件循环负载的来源。

响应缓存 `routes/admin_dashboard.py::_TRENDS_CACHE` 是模块级进程内字典，多 worker 各自冷启动重算。

前端 `pages/AdminPage.tsx` 静态 import `AdminTrendsPage` → `AdminTrendCharts` → `recharts`，
运营中心任一页签都会下载图表库。

## 2. 方案总览

```
                    ┌──────────────────────────────┐
   明细（唯一真源） │ llm_call_metrics / sessions  │
                    └───────────────┬──────────────┘
                                    │ 后台：启动回填 + 60s 交易日刷新 + 30min 全窗口对账
                                    ▼
                    ┌──────────────────────────────┐
   预聚合（缓存）   │ admin_trend_daily            │
                    │ admin_trend_daily_user       │
                    └───────────────┬──────────────┘
                                    │ 请求路径：只读 ≤91 行 + 少量用户行
                                    ▼
                    ┌──────────────────────────────┐
                    │ GET /api/admin/dashboard/... │
                    └──────────────────────────────┘
```

1. **明细数据的聚合搬进后台**，请求路径只读预聚合。
2. **预聚合表本身就是跨 worker 共享的缓存**：删除进程内 `_TRENDS_CACHE`，worker 数量不再影响聚合次数。
3. **会话指标保持实时 SQL**（见 §3.4）。
4. **前端按页签拆 chunk**，趋势页与图表库只在切到趋势时加载。
5. **图表按量纲重做**（双轴、自适应时间单位、稳健纵轴、横轴抽稀）。

## 3. 数据模型

### 3.1 `admin_trend_daily`

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `day` | Text PK | 北京时间日期 `YYYY-MM-DD` |
| `calls` | Integer NOT NULL | 当日 LLM 调用数 |
| `errors` | Integer NOT NULL | 当日 error 非空的调用数 |
| `latency_bins` | Text NOT NULL | 稀疏 JSON 对象 `{"<bin>": <count>}` |
| `built_at` | Text NOT NULL | 最近一次重算该天的时间（UTC ISO）。交易日刷新即使内容没变也推进它——页面「数据更新于 X 前」以它为据，不推进就会一路变旧 |

行数上限 = 窗口天数（90）。

### 3.2 `admin_trend_daily_user`

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `day` | Text PK 部分 | 北京时间日期 |
| `user_id` | Text PK 部分 | 当日发起过 LLM 调用的用户 |

索引 `idx_admin_trend_daily_user_user(user_id)`（按用户排查用，也为后续清理留出索引）。

**为什么不用日计数**：周/月的活跃用户是「并集去重」，日计数相加会重复计数。保留集合才能精确合并。
行数上限 = 天数 × 当日活跃用户数，远小于明细表。

### 3.3 响应时间为什么用直方图

p50/p95 必须能把天合并成周/月，而分位数不可加。跨方言又算不出分位数（SQLite 没有
`percentile_cont`，`log()` 也不是默认可用），所以只能在 Python 侧合并。

- **桶边界**：`1.02^i` 毫秒的几何级数，最后一个桶封顶 `600000` ms（`LATENCY_BIN_CAP_MS`）。
  几何级数让相对误差恒为 ≤2%，与量级无关；450 个左右的桶覆盖 1 ms–600 s。
- **合并**：按桶相加即精确合并（直方图的可加性），代价与调用量无关，只与桶数、天数有关。
- **取值**：返回命中桶的上界，即「不超过该值」，对使用方是保守估计。
- **与现状的关系**：现状对每个时间段做 2048 条蓄水池抽样，本身已是抽样估计；换成直方图后
  估计量更稳定（与行序无关、可复现），代价是与现状的 p50/p95 会有 ≤2% 的差异。
  `basis` 字段随之下发，前端文案同步。这是本设计对「不改变指标定义」的边界：指标定义
  （每个时间段的响应时间 p50/p95）不变，仅估计量从抽样换成分桶。

### 3.4 会话指标为什么保持实时 SQL

`sessions` 只有数千行、已有 `idx_sessions_status_updated` / `idx_sessions_user_updated`，
两个会话聚合合计约 0.1 s，不构成瓶颈。反过来，会话的 `status`/`updated_at` 会随时间迁移
（`running → completed` 会把一条记录从一个日期桶挪到另一个日期桶），做成增量汇总需要在会话写入
路径上挂失效钩子，漏掉一个入口就会静默偏移。因此会话指标继续走实时 SQL，并在 PR 中给出实测耗时。

## 4. 预聚合的写入与刷新

`server/src/blade_agent/server/admin_dashboard/rollup.py` 提供唯一的汇总入口：

```python
async def run_rollup_loop(sessionmaker) -> None        # 常驻循环
def reconcile_window(sessionmaker, *, now, time_budget_s) -> int   # 回填/对账
def refresh_live_window(sessionmaker, *, now) -> int               # 交易日刷新
def read_days(sessionmaker, start_day, end_day) -> dict[str, DayRollup]
```

一次 `reconcile_window` 只做**一趟流式扫描**：

1. 读 `sessions(session_id, user_id)` 建内存映射（数千行）；
2. 流式读 `llm_call_metrics(finished_at, session_id, duration_ms, error) WHERE finished_at >= 窗口起点`，
   在 Python 里按北京时间日期落桶，累计 calls / errors / 直方图 / 用户集合；
3. 与表中现有行逐个比较，**只写有差异的天**（值没变不写）；
4. 删除窗口外的行。

### 4.1 三个触发点

| 触发 | 时机 | 窗口 | 目的 |
| --- | --- | --- | --- |
| 启动回填 | lifespan 启动期同步执行一次 | 最近 90 天 | 冷启动后第一个请求就有数据 |
| 交易日刷新 | 每 60 s | 今天与昨天 | 当天数据滚动、迟到写入；并推进 `built_at` 作为页面新鲜度 |
| 全窗口对账 | 每 1800 s | 最近 90 天 | 会话删除、留存清理造成的删除漂移 |

三者共用同一套汇总代码，区别只在窗口与时间上限。全窗口对账的存在理由：明细行会被
`PayloadLogStore._purge_session_sync`（会话删除）与 `_purge_metrics_before_sync`（留存清理）删掉，
按天增量累加的汇总无法感知删除，只有重算才能收敛。对账间隔决定删除类变更的最长可见延迟。

### 4.2 启动顺序与耗时上限

`create_app` 的 lifespan 里，在数据库初始化之后、创建后台任务之前同步跑一次
`reconcile_window(time_budget_s=...)`。uvicorn 先跑 lifespan 再 bind 端口，entrypoint 又等到
所有 worker 都接受连接才放 nginx 进来，所以「回填没做完就被请求」不会发生。
超出时间上限时提前返回，剩余天由下一轮对账补齐。

### 4.3 多 worker 归属与并发安全

- 只有 daemon worker 跑回填与循环：`if is_multi_worker() and not is_daemon_worker(): return`。
  单 worker 部署（`BLADE_AGENT_PYTHON_WORKERS=1`，生产默认）没有 daemon 标志，由该进程自己跑。
- 每个天的写入是**独立事务**，且按日期升序处理：事务只锁一行（外加该天的用户行），
  多进程并发时锁顺序一致，不会出现 `agent_board_project.workspace_key` 那种多行批量写的互锁。
- 汇总结果与现有行比较后才写，稳态下多数轮次是零写入。

## 5. 读取路径

`collect_trends` 保持现有签名与返回结构（前端与测试的入口不变），内部换成：

```
LLM 类指标（active_users / llm_calls / llm_errors / llm_latency）
    read_days() → 按 bucket key（日/周一/月）在 Python 里合并 → _fill_points()
会话类指标（sessions_created / sessions_outcome）
    保持现有 SQL（_bucket_expression）
```

`_bucket_expression` 的方言分支只服务会话指标，保留；`_percentile`、`_aggregate_latency`、
`_aggregate_active_users`、LLM 分支的 `_aggregate_counts` 全部删除。

### 5.1 范围按北京时间整日对齐

范围起点取首日的 00:00 (+08:00)，不取「now 减去 N 天」的那个瞬时点：预聚合是日粒度的，
用瞬时点会让首桶只算到半天，而会话指标按瞬时点过滤、LLM 指标按整日读，同一张图上两条曲线
覆盖的区间还不一样。对齐之后所有序列从同一时刻起算，首桶是一个完整自然日；轴与时间点数量不变
（7d 仍是 8 个日桶，含今天）。这是一个必须保持的不变量：改动日粒度的读路径时，会话指标与
LLM 指标要一起改，否则又会出现「同一张图两种区间」。

### 5.2 响应结构

`cache: {hit, age_s}` 换成 `data_fresh_at`：进程内缓存删除后 `hit` 没有意义，而真实的新鲜度来自
预聚合表的 `built_at`。前端把「数据缓存于 X 前」改为「数据更新于 X 前」。

## 6. 迁移与兼容

- `server/alembic/versions/<rev>_admin_trend_rollup.py`：建两张表（`down_revision` 跟随 main 上的新 head）。
- `ba/internal/db/db.go::RequiredRevision` 同步到新 head——Go 服务启动时会比对 alembic 版本，
  漏改会让 Go 侧直接报错；`ba/internal/db/db_test.go` 的 head 断言同时生效。
- SQLite 侧由 `Base.metadata.create_all` 建表，无需额外 ALTER。
- `tests/test_pg_portability.py::_ALL_TABLES` 登记两张新表。
- 历史数据不做事先回填：启动回填就是回填，`admin_trend_daily` 是纯派生缓存，
  删掉它只会让下一次对账重建，不影响任何真源数据。

## 7. 前端分包

`AdminPage.tsx` 的 `SectionContent` 改成按页签动态 import，用已存在的
`requireChunkModule` + `withChunkLoadTimeout`（`src/lib/stale-chunk-reload.ts`）包一层，
避免长尾 chunk 加载卡在骨架上。切换页签时外壳（侧栏、标题栏）不动，只有页签区域显示局部骨架；
首次深链无旧内容时同样用局部骨架。图表库因此落在按需 chunk 里，非趋势页签不再下载。

## 8. 前端图表

| 卡片 | 改动 |
| --- | --- |
| 活跃用户与新建会话 | 双 Y 轴：左轴活跃用户、右轴新建会话，轴刻度颜色与曲线一致 |
| 模型调用量与错误数 | 保持柱+线，共用左轴（量级相近） |
| 会话结果分布 | 保持堆叠柱 |
| 模型响应时间 | 纵轴按量级自适应单位（ms/s/min）；纵轴上界取稳健上界（见下）；超出上界的点截断显示并单独标注，精确值走数据表 |
| 全部 | 横轴 `minTickGap` + 短标签，避免 30+ 个「YYYY-MM-DD」重叠 |

响应时间纵轴的稳健上界：取所有 p50/p95 值的 90 分位乘以固定余量，再向上取整到「好看的」
刻度；低于该上界的点正常绘制，高于它的点钉在上界处并以醒目圆点标出，卡片上给出
「N 个时间点超出坐标上限（最高 X）」的说明。这样峰值不会被隐藏，也不会把正常波动压平。

## 9. 测试策略

- `tests/test_admin_dashboard_trends.py`：改成先写入明细、跑一次
  `reconcile_window`，再断言 `collect_trends` 的结果（覆盖日/周/月、空库、留存窗）。
- 新增汇总单测：直方图合并的分位数、跨天用户去重、值未变不写库、窗口外行被清理。
- `tests/test_pg_portability.py`：登记两张新表并保持既有断言。
- 前端：`AdminTrendsPage.test.tsx` 随响应结构更新；图表可读性用一次性探针页 + 浏览器实际渲染截图验证。
- 性能证据：本地按生产规模（75k 明细 / 4.6k 会话）生成数据，测 `collect_trends` 与
  `reconcile_window` 耗时，并用 `EXPLAIN QUERY PLAN` 证明后台扫描走 `idx_llm_call_metrics_finished`。

## 10. 风险与取舍

| 风险 | 取舍 |
| --- | --- |
| 直方图让 p50/p95 有 ≤2% 量化误差 | 现状已是 2048 条抽样；直方图更稳定且代价与数据量无关，误差上限可写进文案 |
| 删除类变更最多 30 分钟才收敛 | 对账间隔可调；不做写入路径失效钩子是为了避免「漏挂一个入口就静默漂移」 |
| 后台全窗口对账每次读窗口内全部明细 | 明细受 30 天留存限制，窗口固定 90 天；稳态下只写变化的天 |
| 新表引入 Alembic head 变更 | 必须同步 `ba/internal/db/db.go::RequiredRevision`，否则 Go 侧启动即报错（CI 有对应断言） |

## 11. 验证结果

**本地基准**（75 460 条明细 / 4 585 个会话，SQLite；生产是 PG，绝对值会有差异）：

| 场景 | 改造前 | 改造后 |
| --- | --- | --- |
| `collect_trends(30d, day, 6 指标)` | 349–357 ms（峰值 477 ms） | 6.6–18.5 ms |
| `collect_trends(30d, week)` | 463–477 ms | 8.4–9.8 ms |
| `collect_trends(90d, day)` | 355–358 ms | 6.1–6.4 ms |
| 后台全窗口回填（91 天） | — | 179–222 ms，一次性 |
| 后台交易日刷新（每 60 s） | — | 11–16 ms，稳态零写入 |

读数一致性（同一库、同一时刻）：

| 指标 | 与改造前的偏差 |
| --- | --- |
| `active_users` / `sessions_created` / `llm_calls` / `llm_errors` | 0.00% |
| `llm_latency` | 最大 8.06% |

`llm_latency` 的差异来自估计量本身：以全量明细算出的精确分位数为基准，直方图最大偏差 **1.96%**，
改造前的 2048 条蓄水池抽样最大偏差 **6.20%**——新估计量更准。

后台扫描走索引：`EXPLAIN QUERY PLAN` 输出
`SEARCH llm_call_metrics USING INDEX idx_llm_call_metrics_finished (finished_at>? AND finished_at<?)`，
因此不需要为分桶表达式新增索引（分桶已移到预聚合表上）。

**浏览器实测**（生产构建 `dist` + 真实后端，冷缓存、禁缓存导航）：

- 深链 `/admin?tab=trends` 只多取 `AdminPage`、`AdminTrendsPage`、`LineChart`(recharts) 及其小工具 chunk，
  没有加载其他页签的 chunk。
- 深链 `/admin?tab=overview` 不请求 `AdminTrendsPage`、`LineChart`、`OpsDashboard`、`SessionsConsolePage`、`ModelConfigPanel` 中的任何一个。
- 构建图上：`AdminPage` chunk 从 160.62 kB 降到 9.82 kB，recharts 仅由 `AdminTrendsPage` 静态引用；
  `pnpm dist:check`（总 dist 门禁 + 首屏依赖门禁）通过。
- 页面实测：双 Y 轴两侧刻度可读、响应时间纵轴为 `0 ms / 40 s / 2 分` 这类自适应单位且无截断、
  横轴 31 个点抽稀后无重叠；注入 540 000 ms 慢调用后，越界点被压平并显示三角标记，
  卡片给出「有 1 个时间点超出坐标上限（最高 9.1 分），已截断显示，精确值见数据表」。

# 实施计划

- [x] 1. 预聚合表与迁移
  - `server/src/blade_agent/server/db_models.py` 增加 `AdminTrendDaily`、`AdminTrendDailyUser`
  - `server/alembic/versions/<rev>_admin_trend_rollup.py` 建表，`down_revision` 跟随 main 上的新 head
  - `ba/internal/db/db.go::RequiredRevision` 同步到新 head
  - `tests/test_pg_portability.py::_ALL_TABLES` 登记两张新表
  - _需求 1、2、3_

- [x] 2. 汇总模块 `admin_dashboard/rollup.py`
  - 一趟流式扫描算每日 calls/errors/直方图/用户集合
  - 与现有行比较后只写有差异的天，按天独立事务、日期升序
  - `reconcile_window`（含时间上限与窗口外清理）、`refresh_live_window`、`run_rollup_loop`
  - `read_days` 供请求路径读取
  - _需求 1、2_

- [x] 3. 请求路径改造
  - `trends.py`：LLM 指标改读预聚合，删除蓄水池抽样与逐项 SQL；会话指标保持实时 SQL
  - `routes/admin_dashboard.py`：删除进程内 `_TRENDS_CACHE`，`cache` 换成 `data_fresh_at`
  - `app.py`：lifespan 里跑一次启动回填并拉起刷新循环、关闭时取消
  - _需求 1、2_

- [x] 4. 后端验证
  - 更新 `tests/test_admin_dashboard_trends.py`，新增汇总模块单测
  - 生产规模基准脚本（75k 明细 / 4.6k 会话）：`collect_trends` 前后耗时、`reconcile_window` 耗时
  - `EXPLAIN QUERY PLAN` 证明后台扫描走 `idx_llm_call_metrics_finished`
  - 跑相关 pytest（含 pg portability、shard 校验）
  - _需求 1、2_

- [x] 5. 前端分包
  - `AdminPage.tsx` 各页签改按需 import，切换时保持外壳、局部骨架
  - `AdminTrendsPage.tsx` 适配 `data_fresh_at` 与新的 `basis` 文案
  - 调整 `AdminPage.test.tsx` 断言到外壳/标题这类可观察行为
  - _需求 3_

- [x] 6. 图表重做
  - `AdminTrendCharts.tsx`：双轴、自适应时间单位、稳健纵轴 + 异常点标注、横轴抽稀
  - _需求 4_

- [x] 7. 交付验证
  - `pnpm --filter @agent/web build` + `pnpm dist:check`（首屏门禁）
  - 浏览器冷缓存深链 `/admin?tab=trends` 与其他页签的实际请求集合
  - 图表实际渲染截图
  - _需求 3、4_

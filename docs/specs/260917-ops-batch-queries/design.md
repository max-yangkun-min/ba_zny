# 会话洞察批量查询

解决 #2839。当前问题清单逐条读取批次、标签、关联和会话，时间范围筛选也逐条读取会话，能力与批次对比按批次查询。SQL 往返数随会话/问题/批次数增长。

本期仅修改 `server/routes/admin_ops.py` 的读取实现：批量加载请求涉及的会话摘要，问题与标签/批次联查、一次读取关联，能力和对比一次读取已完成批次的分析记录，失败事件按批次及会话聚合。会话只加载响应和日期筛选需要的字段，避免读取会话的大型 JSON 内容；批量 IN 每组 500 个参数。

约束：不改变返回字段、去重、时间范围边界、别名、脱敏和排序语义；日期仍在 Python 解析，支持现有时区偏移、无时区和无效值处理，不把 TEXT 日期改为字典序比较。无筛选时仍计入已删除会话的分析记录，详情只返回仍存在的会话。问题影响次数保持原值；对比只计入该批次分析会话的失败事件，失败率按失败会话去重。

覆盖入口：overview、tasks、capabilities、两类 sessions 下钻、issues、detours、compare。消费者为内置 OpsDashboard，均保持管理员鉴权和同步 FastAPI 路由（在线程池执行）。不改异步 scheduler、SDK、数据库 schema 或分析算法，不添加缓存和配置项。

验证：离线临时数据库包含重复批次关联、缺失会话、不同日期表达和失败事件；检查结果、SQL 次数随数据规模的增长，以及相同数据集的前后耗时。读取逻辑继续在线程池内，新增工作不进入 event loop。PR 暂保持 OPEN，供用户先审阅。

## 验证证据

本机 SQLite 临时库，200 个存在会话、1 个已删除会话 ID、4 个已完成批次及 1 个运行中批次、200 个有关联的问题与无关联/运行中问题。每接口 3 次读取，取中位数；同一数据集逐项断言返回 JSON 完全相等。以下数值不能当作线上 PostgreSQL 的绝对延迟。

| 接口/范围 | SQL 前 → 后 | 毫秒前 → 后 |
| --- | ---: | ---: |
| overview:all | 3 → 3 | 0.7 → 0.67 |
| tasks:all | 2 → 2 | 3.68 → 2.98 |
| capabilities:all | 5 → 1 | 2.74 → 2.76 |
| issues:all | 605 → 3 | 34.16 → 2.37 |
| detours:all | 805 → 2 | 48.41 → 4.55 |
| compare:all | 13 → 3 | 3.65 → 3.67 |
| task_sessions:all | 202 → 2 | 13.53 → 1.42 |
| capability_sessions:all | 202 → 2 | 14.16 → 3.12 |
| overview:filtered | 204 → 4 | 11.01 → 1.61 |
| tasks:filtered | 806 → 3 | 44.47 → 5.02 |
| capabilities:filtered | 1613 → 2 | 89.73 → 3.59 |
| issues:filtered | 725 → 3 | 37.22 → 2.12 |
| detours:filtered | 1285 → 2 | 69.79 → 4.83 |
| compare:filtered | 817 → 4 | 46.33 → 4.72 |
| task_sessions:filtered | 925 → 2 | 49.69 → 1.45 |
| capability_sessions:filtered | 925 → 2 | 51.48 → 3.42 |

复现（仓库根目录）：

```sh
git show 0bdead9aa:server/src/blade_agent/server/routes/admin_ops.py > /tmp/admin_ops_before.py
uv run python docs/specs/260917-ops-batch-queries/benchmark.py /tmp/admin_ops_before.py
```

21 个相关测试通过（`-n 4 --dist loadfile`）；新增规模/语义回归覆盖 12 和 520 个会话，较大用例 0.46 秒。Ruff 与修改模块 Pyright 通过。查询仍在同步路由线程池内，减少数据库往返、ORM 对象的重复构建以及大型会话 JSON 的读取；没有新增 event loop 同步 IO。未进行线上或真实 PostgreSQL 性能测量。

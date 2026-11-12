# 实施计划

一个 PR 交付全部任务。

- [x] 1. `/api/config` 的 13 个字段进 Go
  - 读 4 个偏好（nav / sentry / asr / site visits）与 6 个环境变量
  - 任一来源不可读时回退默认值，不返回 5xx
  - nav 按 `{schema_version, tabs}` 信封解析；sentry 保存值整体接管
  - 差分基准：`testdata/runtime_config_golden.json`（录自真实 Python 响应）
  - _需求：3.1–3.4_

- [x] 2. 响应缓存表与刷新调度
  - `model_catalog_cache` 表，Go 启动 `CREATE TABLE IF NOT EXISTS`
  - 表名登记进 `host/db.py` 的 `_GO_TABLES`
  - 30 秒新鲜窗口，失败与成功共用（与 Python 一致）
  - singleflight 收敛并发回源；后台 worker 刷新陈旧条目
  - 失败不写缓存，避免把坏结果锁住一整个窗口
  - _需求：1.1–1.5_

- [x] 3. `/api/config/models` 改为缓存 + 透传
  - Go 不解析响应体，原样返回 Python 的 payload
  - 缓存键 = sha256(scope + llm.runtime_config 原文)
  - 匿名与已登录分开缓存（Python 对匿名裁剪直连字段）
  - Python 不可达且无缓存时返回 502 而非空列表
  - _需求：2.1–2.4、1.5_

- [x] 4. Python 内部接口
  - `POST /internal/runner/models-config`，service-key 鉴权
  - 复用 `get_models_config` 与 `_clear_direct_service`，不复制逻辑
  - `config.py` 移除两条已迁路由，保留 `/api/config/capabilities` 与目录构建函数
  - _需求：2.1、1.3_

- [x] 5. 切流与回滚面
  - `server.go` 注册两条路由，重新生成 `blade-agent-go-routes.conf`
  - `Service.Start()`/`Close()` 接入生命周期（后台刷新依赖它）
  - 缓存表创建失败时启动失败，不带 nil store 继续服务
  - _需求：4.1、1.2_

- [x] 6. 验证与交付证据
  - Go：缓存三态、并发收敛、scope 隔离、失败不写缓存、透传不 reshape
  - Python：内部接口的匿名裁剪与未知字段拒绝
  - 差分：`/api/config` 逐字段比对通过
  - _需求：全部_

## 交付记录

第一版（把目录逻辑移植到 Go）在 review 中被否决：5 条 P1 同源于 Go 重新实现了
响应构造。改为 Go 只做缓存与透传后重写，见 design.md「结论」。

# 技术设计：Blade 已发布应用轻量访问统计

## 1. 设计结论

本期采用 Blade 内部自托管的轻量统计 MVP，不引入独立统计产品作为运行时依赖。

```text
Blade 发布流程
  -> 生成并持久化稳定 analytics_app_id
  -> 注册统计应用
  -> 向发布归档 HTML 注入固定版本 Blade tracker
  -> 上传应用

已发布应用
  -> 异步 POST page_view
  -> Blade Server 校验、幂等写入
  -> SQLite / PostgreSQL

作者页面
  -> 查询 summary
  -> 查询最近 7 天 timeseries
```

首发版的核心原则：

- 少组件：不新增 Redis、ClickHouse、Kafka、独立 analytics worker 或独立统计数据库；
- 少能力：只做 page view、匿名 visitors 和日趋势；
- 少协议：只接受固定的 `page_view`，不开放自定义事件属性；
- 少入口：已发布应用统计走 REST；页面选择继续走现有预览 bridge；
- 失败隔离：统计失败不影响应用发布后的业务运行；
- 数据最小化：不保存原始 IP、Cookie、Authorization、token、secret、表单值或页面正文。

## 2. 为什么本期不采用 GoatCounter / Umami

GoatCounter 自托管版支持 SQLite 和 PostgreSQL，并提供轻量浏览器 `count.js`。Umami 也有轻量 tracker。但二者都是完整统计服务，不只是一个独立 npm tracker：需要额外部署、配置、迁移、权限适配和升级维护。

对于本项目的规模假设：

- 用户不超过 1,000；
- 同时使用人数不超过 100；
- 只需要访问次数、匿名独立访客数和趋势；

当前自研 tracker + 现有平台数据库的总成本更低，且应用 owner、发布记录和查询权限已经在 Blade 内部。

### 2.1 后续引入 GoatCounter 的可行方案

如果未来需要来源、设备、浏览器等更丰富指标，可以采用：

```text
一个 GoatCounter 实例
  -> 独立 PostgreSQL 数据库或 schema
  -> Blade 发布时托管并注入 count.js
  -> Blade 保存 app_id 与 GoatCounter site/path 的映射
  -> Blade Server 通过 GoatCounter HTTP API 查询
  -> Blade 自己执行 owner 权限校验
```

不建议：

- 把 GoatCounter 内部表纳入 Blade Alembic 迁移；
- 让 Blade 直接依赖 GoatCounter 内部 SQL schema；
- 只复用 GoatCounter `count.js` 却自己实现一套不兼容 collector；
- 把 GoatCounter 管理 API key 注入浏览器；
- 将 GoatCounter 管理后台直接暴露给普通应用作者。

如果采用完整 GoatCounter，首选“每个应用一个 site”以获得清晰隔离；如果应用数量很多，也可以一个共享 site 加应用路径前缀，但 Blade 必须自己完成路径过滤和作者报表，不能直接透传原生后台。

## 3. 当前范围

### 3.1 本期包含

- 发布应用自动注入固定版本 tracker；
- 稳定 `analytics_app_id`；
- `page_view` 事件；
- 匿名 visitor ID 哈希；
- event ID 幂等；
- 最近 7 天趋势；
- 作者 owner 校验；
- 90 天统计明细保留；
- 请求体、批量大小、字段长度和时间窗口校验；
- 基础公开采集接口保护；
- 现有已发布应用页面展示统计入口。

### 3.2 本期不包含

- `@blade-hq/app-runtime` npm 包；
- 自定义事件 `track()`；
- 来源、设备、浏览器、地理位置等扩展指标；
- 登录用户统计；
- 独立统计服务；
- 页面选择 runtime；
- 自动点击、填写、提交或业务动作；
- 实时数据推送。

## 4. 数据模型

首发版继续使用现有数据库连接和迁移体系。统计表由 Blade 管理，不依赖 GoatCounter 内部表。

### 4.1 应用统计注册表

```sql
app_analytics_apps(
  app_id TEXT PRIMARY KEY,
  service_key TEXT UNIQUE NULL,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  deployment_id TEXT NULL,
  enabled BOOLEAN NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)
```

`app_id` 由首次发布生成随机业务 ID，并通过不可变的 `service_key`（当前为 Blade OS managed service name）关联到部署记录。不能每次由可变的 `session_id + app_name` 临时计算。

推荐在现有发布/部署记录增加或复用稳定字段：

```text
analytics_app_id
```

如果现有 `DeployRecord` 没有合适的持久化字段，应在部署记录中新增，而不是只把 ID 放在 API 返回值里。

### 4.2 访问明细表

```sql
app_analytics_events(
  app_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  deployment_id TEXT NULL,
  event_type TEXT NOT NULL,
  route TEXT NOT NULL,
  title TEXT NOT NULL,
  visitor_hash TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY(app_id, event_id)
)
```

当前实现仍使用单列 `event_id` 主键以降低迁移复杂度，但代码会检查重复 ID 是否属于同一 `app_id`，避免跨应用幂等污染。后续可改为联合唯一约束。

索引：

```text
(app_id, occurred_at)
(app_id, visitor_hash)
```

### 4.3 保留周期

首发版默认保留 90 天明细。清理可以通过：

- 已有定时任务框架；或
- Server 启动时执行一次有上限的清理；或
- 后续增加轻量后台清理任务。

清理条件：

```text
occurred_at < now - 90 days
```

清理失败不得影响主服务启动；必须记录日志并在下一周期重试。

## 5. 事件协议

### 5.1 请求

```http
POST /api/app-runtime/v1/events
Content-Type: application/json
```

```json
{
  "schema": "blade.app_runtime.event.v1",
  "events": [
    {
      "app_id": "app_xxx",
      "deployment_id": "deploy_xxx",
      "event_id": "evt_xxx",
      "type": "page_view",
      "occurred_at": "2026-08-12T09:30:00.000Z",
      "visitor_id": "anonymous-browser-id",
      "page": {
        "path": "/dashboard",
        "title": "销售看板"
      }
    }
  ]
}
```

### 5.2 最小约束

```text
单请求最多 20 个事件
单请求最大 32 KB
event_id <= 128 字符
visitor_id <= 256 字符
path <= 256 字符
title <= 200 字符
occurred_at: 当前时间前 7 天至未来 10 分钟
type 仅允许 page_view
```

`page` 只允许固定字段：

```text
path
title
```

未知字段可以被忽略，但不应把任意 JSON 原样保存。

### 5.3 匿名访客

浏览器生成 visitor ID：

```text
localStorage 可用 -> 保存随机 ID
localStorage 不可用 -> 当前页面生命周期内使用内存 ID
```

服务端只保存：

```python
sha256(app_id + "\0" + visitor_id)
```

服务端不返回 visitor ID，也不使用原始 IP 作为唯一标识。

### 5.4 幂等

处理逻辑：

```text
查询 (app_id, event_id)
  -> 不存在：写入
  -> 已存在且内容属于同一 app：返回 duplicates
  -> 已存在但属于其他 app：拒绝 event_id 冲突
```

数据库层最终应使用 `(app_id, event_id)` 联合唯一约束。

## 6. 浏览器 tracker

首发版继续由 Blade Server 在发布归档的 HTML 入口注入固定脚本，不从外部 CDN 加载。

脚本行为：

- 页面加载后异步发送 page view；
- 包装 `history.pushState` 和 `history.replaceState`；
- 监听 `popstate` 和 `hashchange`；
- 同一页面生命周期内按 pathname 去重；
- 使用 `sendBeacon`，不支持时使用 `fetch(..., keepalive: true)`；
- 所有网络错误吞掉；
- 不发送认证头；
- 不阻塞首屏；
- 重复初始化时直接返回；
- `dispose()` 恢复 history 方法并移除监听器。

必须提供本地 ID fallback，不能只依赖：

```javascript
crypto.randomUUID()
```

推荐：

```javascript
function createId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}
```

## 7. 发布流程

### 7.1 推荐时序

```text
1. 确认部署记录的不可变 service key
2. 生成或读取稳定 analytics_app_id，并注册/更新 app_analytics_apps
3. 构建应用归档
4. 如果统计已启用，注入 endpoint + analytics_app_id
5. 上传 Blade OS
6. 更新 deployment_id
```

如果部署记录尚未能提供稳定 ID，应先完成数据模型确认，不得继续使用 `session_id + app_name` 作为长期身份。

### 7.2 统计未启用

以下情况不注入 tracker，也不应在作者页显示为“已启用”：

- `BLADE_PUBLIC_API_URL` 缺失；
- 应用配置明确关闭统计；
- 当前发布模式是本地开发；
- 统计注册失败且产品策略选择关闭统计。

发布成功不应因统计注册或注入失败而失败，但应用记录需要明确 `analytics_enabled=false`，避免出现“后台已注册但应用没有脚本”的假状态。

## 8. API

### 8.1 公开上报

```text
POST /api/app-runtime/v1/events
```

此接口加入公开采集白名单，不要求访客登录。它只负责接收匿名观测值，不能作为应用授权接口。

必须增加：

- 请求体大小限制；
- 基础速率限制；
- 固定 schema 校验；
- 批量上限；
- 时间窗口；
- 应用存在和 enabled 校验；
- deployment 归属校验；
- event ID 冲突校验。

### 8.2 作者查询

```text
GET /api/published-apps/{app_id}/analytics/summary
GET /api/published-apps/{app_id}/analytics/timeseries?days=7
```

查询必须通过当前用户身份校验，不接受客户端传入 owner ID。

建议返回：

```json
{
  "app_id": "app_xxx",
  "period_days": 90,
  "page_views": 120,
  "visitors": 32,
  "first_seen_at": "...",
  "last_seen_at": "..."
}
```

`period_days` 应明确当前 summary 的统计周期，避免“总访客”与“最近 7 天访客”混淆。

## 9. 成本与容量

按 1,000 用户、100 并发和基础 page view 指标估算：

- 继续使用现有 Blade Server；
- 继续使用现有 SQLite 或 PostgreSQL；
- 不增加独立缓存和消息队列；
- 事件明细按 90 天清理；
- 查询默认限制 90 天窗口；
- 批量上报最多 20 条；
- 通过 `(app_id, occurred_at)` 和 `(app_id, visitor_hash)` 索引支持查询。

需要重点控制的不是数据库容量，而是：

- 公开接口刷量；
- SQLite 写锁竞争；
- 统计明细无限增长；
- 错误数据污染作者报表。

若后续事件量明显增长，再考虑按日聚合表；当前不提前引入。

## 10. 现有页面选择能力

本期不改成 npm runtime。继续复用：

```text
AppDevPreviewPanel
HtmlPreview
_session_preview_proxy.py
html-selection-script.ts
html-element-selection.ts
```

后续如果外部应用明确需要选择和高亮，再单独设计 `@blade-hq/app-runtime`，并先统一现有 Web 与 SDK 的协议和脱敏逻辑，避免两套判定分叉。

## 11. GoatCounter 后续接入边界

如果未来选择 GoatCounter：

```text
GoatCounter count.js
  -> Blade 本地托管或发布归档内置
  -> GoatCounter 自托管服务
  -> 独立 PostgreSQL 数据库或 schema
```

Blade 负责：

- `app_id` 到 GoatCounter site/path 的映射；
- owner 权限；
- 管理 API key；
- 作者侧报表 API；
- 统计关闭和应用下线后的数据策略。

禁止：

- 把 GoatCounter API key 放入浏览器；
- 直接读取 GoatCounter 内部表；
- 把 GoatCounter 迁移混入 Blade Alembic；
- 只复用 count.js 却自定义一套不兼容的 collector，除非先固定适配协议和升级策略。

## 12. 测试策略

### 12.1 Server

- 未知 app_id；
- 关闭统计的 app；
- owner 越权；
- 重复 `(app_id, event_id)`；
- 跨 app 相同 event_id；
- 批量上限；
- 请求体大小；
- 路径 query/hash 清理；
- visitor hash 不出现在响应；
- 时间窗口；
- deployment 不匹配；
- 90 天清理；
- 统计写入失败不影响发布结果。

### 12.2 Tracker

- 首次加载；
- SPA pushState；
- replaceState；
- popstate；
- hashchange；
- sendBeacon fallback；
- fetch 失败；
- `crypto.randomUUID` 不可用；
- 重复初始化；
- dispose 后不再上报；
- 不发送 Cookie 和 Authorization。

### 12.3 发布与 Web

- 发布前统计注册；
- 无统计 endpoint 时不注入且状态准确；
- 重新部署保持 `analytics_app_id`；
- 应用改名保持 `analytics_app_id`；
- 应用列表和详情字段一致；
- 统计对话框暂无数据和服务不可用状态；
- 现有预览选择测试不回归。

## 13. 未决事项

以下事项在实现前需要产品确认：

1. 统计明细保留 30 天还是 90 天；本方案默认 90 天；
2. 是否默认开启已发布应用统计；本方案默认开启，但允许平台配置关闭；
3. 现有部署记录中哪一个字段可稳定承载 `analytics_app_id`；
4. `BLADE_PUBLIC_API_URL` 是否始终是发布应用浏览器可访问的地址；
5. 统计页面是否只展示最近 7 天，还是允许作者选择 30/90 天。

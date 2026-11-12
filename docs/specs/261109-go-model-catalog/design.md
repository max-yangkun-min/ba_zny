# 设计：/api/config 迁入 Go，模型目录保持 Python

需求见 [requirements.md](requirements.md)。基线：main `467a585bdd`。

## 结论：Go 只做缓存，不做模型语义

第一版尝试把模型目录整体移植到 Go，review 发现 5 条 P1 全部来自同一个根因：
Go 侧重新实现了响应构造，导致字段名、可用性过滤、label 消歧、reasoning 档位
都与原实现不同（`web/apps/web/src/agent/api/resources/api/models.ts` 要求 `label`
必填，臆造的 `name` 会让前端 arktype 校验直接失败）。

改为**Go 只缓存 Python 产出的响应体**。这样「保持原始能力」是结构性保证，
不依赖 Go 逐条复现 Python 的规则。

| 能力 | 归属 |
| --- | --- |
| provider 探测、override 规则、label 消歧、reasoning 档位、按用户裁剪 | Python（不变） |
| 30 秒响应缓存与并发收敛 | Go |
| `/api/config` 的 13 个字段 | Go（差分验证通过） |

## 不变量

| 编号 | 约定 |
| --- | --- |
| I1 | Go 不解析模型响应体，原样透传 Python 的输出。 |
| I2 | 缓存新鲜窗口 30 秒，与 Python `ModelCatalogService` 一致；成功与失败共用一个窗口。 |
| I3 | 匿名与已登录的响应必须分开缓存：Python 对匿名调用裁剪了直连字段。 |
| I4 | `llm.runtime_config` 参与缓存键，管理员改配置后立即失效。 |
| I5 | Python 不可达且无缓存时返回 502，不返回空模型列表。 |
| I6 | 不新增部署环境变量；`model_catalog_cache` 是 Go 独占表，不新增 Alembic 迁移。 |

## 架构

```mermaid
sequenceDiagram
    participant W as Web
    participant G as Go /api/config/models
    participant C as model_catalog_cache
    participant P as Python /internal/runner/models-config

    W->>G: GET /api/config/models
    G->>C: 读 cache_key(scope + runtime_config 摘要)
    alt 命中且 < 30s
        C-->>G: payload
        G-->>W: 200 原样
    else 命中但已过期
        C-->>G: 旧 payload
        G->>G: 投递后台刷新
        G-->>W: 200 旧 payload
    else 未命中
        G->>P: POST {user_id, token, header}
        P->>P: get_models_config() + 匿名裁剪
        P-->>G: payload
        G->>C: 写缓存
        G-->>W: 200 原样
    end
```

### 缓存表

```sql
CREATE TABLE IF NOT EXISTS model_catalog_cache (
  cache_key  TEXT PRIMARY KEY,
  payload    TEXT NOT NULL,
  fetched_at BIGINT NOT NULL
);
```

Go 启动时 `CREATE TABLE IF NOT EXISTS`，表名登记在 `host/db.py` 的 `_GO_TABLES`，
Python 的 `compare_metadata` 忽略它。

### 缓存键

```
cache_key = sha256(scope + "\x00" + llm.runtime_config 原文)[:32]
scope ∈ { "anonymous", "user:<sha256(user_id)[:16]>" }
```

`scope` 必须参与，因为 Python 对匿名调用清空了 `baseUrl`/`defaultServiceModel`/
`serviceModelId`；`runtime_config` 必须参与，否则管理员改完 provider 要等 30 秒。

### 失败语义

- Python 调用失败**不写缓存**，保留旧条目及其时间戳，下一次请求重试。
- 无缓存且 Python 失败时返回 502，而不是 `{"models":[]}`——空列表在前端读起来是
  「没配置任何模型」，会把故障掩盖成配置问题。

## 与 Python 的差异

只有一处，且是改进：陈旧条目的刷新走后台 worker，Python 是在请求里同步探测。
新鲜窗口、失败窗口、响应内容均未改变。

## 过渡期

`/api/admin/model-config`（26 条路由）仍在 Python，并继续使用 Python 自己的
`ModelCatalogService`。它和 Go 的缓存互不知情，但两者读的是同一份配置、同一份
探测结果，差异只体现在缓存时刻。阶段 7 迁移时统一。

## 测试策略

| 层 | 内容 |
| --- | --- |
| Go 单元 | 缓存命中/过期/未命中三态；并发同 key 只回源一次；scope 隔离；失败不写缓存；非 GET 拒绝 |
| Go 透传 | Python 返回的 payload 逐字节相同（不 reshape） |
| Python 单元 | 内部接口：匿名裁剪、已识别用户保留、未知字段 422 |
| 差分 | `/api/config` 用真实 Python 响应做 golden，逐字段比对 |

## 风险

| 风险 | 处理 |
| --- | --- |
| 缓存键漏掉维度导致串数据 | scope + runtime_config 均参与；测试覆盖匿名/用户 A/用户 B 互不命中 |
| Python 响应结构变化后旧缓存仍被返回 | 窗口只有 30 秒，影响有界；配置变化即换 key |
| Go→Python 多一跳 | 低频接口，30 秒内零回源；管理页仍直连 Python |

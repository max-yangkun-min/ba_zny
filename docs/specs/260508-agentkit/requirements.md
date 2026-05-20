# 需求文档：AgentKit（被集成 SDK）

## 简介

外部团队基于 blade-agent 做集成时，目前成本高：需阅读 server 源码、手接 Socket.IO，或复制私有 `web/packages/core`。本需求将「被集成」提升为一等能力：发布 **npm `@bladeai/agent-kit`**（与内部实现同源 dogfood）、可选 **PyPI `blade-agent-kit`（REST-only v1）**，并用 **requirements / design / tasks** 与仓库其他 spec 保持一致。

架构与契约细节见 [design.md](./design.md)；实施勾选见 [tasks.md](./tasks.md)。

## 关键决策（追溯）

| ID | 决策 | 说明 |
|----|------|------|
| **D-01** | v1 不承诺同页多会话实例 | 与当前 BA 一致：单时刻单聚焦会话 |
| **D-02** | Python v1 仅 REST | 不包含 Socket.IO 客户端；场景 2 流式后置 |
| **D-03** | 服务凭证优先用 Casdoor Keys | 不在 BA 平行再造 AK 控制台；验证见 design §5 |
| **D-04** | 对内对外同一包路径 dogfood | `apps/web` 仅依赖 `@bladeai/agent-kit`，不直接依赖 `@bladeai/agent-core` |

## 需求

### 需求 1 — npm 包与分层导出

**用户故事：** 作为前端集成方，我想要按子路径按需引入「无 UI 客户端 / React / 组件」，以便控制依赖体积并与自有技术栈组合。

#### 验收标准

1. 当集成方安装 `@bladeai/agent-kit` 时，系统应提供子路径导出 **`/`**、**`/client`**、**`/react`**、**`/ui`**（及与现状对齐的 `chat`、`plan`、`session`、`workspace`、`api/*` 等），与 [design.md](./design.md) §2 一致。
2. 当 blade-agent 主站构建 `apps/web` 时，系统应 **仅** 通过 `@bladeai/agent-kit` 引用上述能力（D-04）。
3. v1 **对外仅声明支持 React + TypeScript**；完整对接示例见 [`examples/react-sdk-example/`](../../../examples/react-sdk-example/) 与 [`examples/README.md`](../../../examples/README.md)。

### 需求 2 — 凭证注入与主站兼容

**用户故事：** 作为嵌入宿主开发者，我想要在不走全局 Zustand 的情况下为 REST 与 Socket 提供 Bearer，以便在第三方页面中集成。

#### 验收标准

1. 当调用方通过 `configureClient({ baseUrl, auth })` 或 `AgentKitProvider` 注入 `auth` 时，系统应将 **REST** 与 **Socket 握手** 的 token 来源统一到该注入逻辑（见 design §4）。
2. 当未注入 `auth` 时，系统应保持与现有 BA 一致的行为（全局 `useAuthStore` + cookie refresh 路径）。

### 需求 3 — 对外契约文档

**用户故事：** 作为集成方架构师，我想要在一份设计文档中看到 REST 与 Socket 的约定表，以便与后端联调而不读遍源码。

#### 验收标准

1. 当查阅本 spec 的 [design.md](./design.md) 时，读者应能找到 **REST 路径与鉴权类型（含 query token 例外）** 的汇总表（§6）。
2. 当查阅 [design.md](./design.md) 时，读者应能找到 **Socket.IO 事件（上行/下行）** 列表（§7）。
3. 当规划错误处理时，读者应能在 design §8 中看到 **现状与目标错误体** 的说明。

### 需求 4 — 鉴权与 Casdoor Keys

**用户故事：** 作为平台架构师，我想要优先使用 Casdoor 自带的 Keys 管理 AK/SK，以便避免重复建设密钥存储。

#### 验收标准

1. 当评估服务间调用凭证时，团队应完成 design §5 中的 **待验证项**（换票/校验 JWT、Socket 是否接受同一 Bearer），并在验证记录表中登记结论。
2. 当 Casdoor Key 无法换取资源服务器可用 JWT 时，系统应在设计层面预留 **Client Credentials 或薄适配层** 路线（不复制 Keys UI）。

### 需求 5 — Python REST 客户端（v1）

**用户故事：** 作为后端集成方，我想要用 Python 调用会话与历史等 REST API，以便做多系统编排（不要求实时流）。

#### 验收标准

1. 当使用包 `blade-agent-kit`（wheel 自仓库根 `dist/` 安装，见 design §9）时，开发者应能完成 **健康检查、会话 CRUD、历史、工作区 list_dir、检查点** 等 REST 调用，见 [design.md](./design.md) §9 方法表。
2. 当查阅文档时，读者应明确 **v1 官方 PyPI/wheel 不包含** Socket.IO 客户端（D-02）；`examples/python/scripts/09_socket_subscribe.py` 仅为契约参考。
3. 当验收 Python 集成时，应能运行 `examples/python/scripts/00_run_all.py` 完成端到端冒烟（见 [examples/README.md](../../../examples/README.md)）。

### 需求 6 — 嵌入与安全说明

**用户故事：** 作为安全/运维角色，我想要在文档中看到 iframe 与 CSP 的注意点，以便对外交付时配置正确。

#### 验收标准

1. 当实施场景 0（嵌入）时，集成方应能依据 [design.md](./design.md) §10 完成 **CSP / frame-ancestors / token 传递** 的评审清单。

# 设计文档：自定义模型服务商

## 1. 问题

用户级模型配置（`personal_models` 表 + `personal::` 前缀 + `resolve_profile`）与管理员模型配置（`RuntimeModelSettings` + `providerId::modelName`）是两套完全独立的实现。用户级那一套在四个位置把模型固定成最小能力：

| 位置 | 固定内容 |
|---|---|
| `server/personal_models.py:41` `resolve_profile` | `supports_vision=False`, `enable_thinking=False`, `thinking_request_format="none"`, `supports_stream_usage=False`, `max_tokens=None` |
| `server/routes/internal_runner.py:393` `_runner_provider` | 命中 `personal_key` 直接返回不含 `thinking_params` / `reasoning_fallbacks` / `temperature` / `top_p` / `max_tokens` / `tool_result_image_mode` / `vision_override_epoch` 的最小 provider |
| `ba/internal/server/runtime_config.go:346` `appendPersonalModels` | 目录项写死 `thinkingAvailable: false`, `supportsImage: false` |
| `web/.../PersonalModelsPanel.tsx` | 只有服务地址、模型名、密钥、上下文上限四个字段 |

第三条是最容易漏的：对话输入框的思考强度下拉读取 `/api/config/models` 的 `reasoningLevels`，而这个响应由 Go 拼接，Python 的 `get_models_config` 不参与个人模型。只改 Python 会出现「配置页能填思考，输入框没有档位」的静默失效。

## 2. 目标与非目标

**目标**

- 用户级配置复用 `RuntimeModelSettings` 的存储、字段、解析与校验。
- 用户级配置复用 `_runner_provider` 的执行路径，模型标识与管理员一致。
- 设置页简单配置 + `/settings/models/:providerId` 完整配置。
- 内置插件提供对话式配置，先验证后保存。

**非目标**

- 不改变管理员配置的任何现有行为。
- 不动 `/connectors` 入口，不新增通用插件能力声明机制。
- 不提供删除工具（智能体只能新增与修改）。
- 不放开个人模型的服务端出站地址限制。
- 不做数据迁移（功能未上线）。

## 3. 架构

```mermaid
flowchart TB
    subgraph FE["前端"]
        SP["设置 · 我的模型<br/>简单配置"]
        CFG["/settings/models/:providerId<br/>完整配置（复用 ModelEditor）"]
        CARD["MCP App 卡片<br/>对话内配置"]
    end
    subgraph API["BA 路由"]
        UAPI["/api/users/me/model-config/*<br/>（薄包装，owner=auth.user")
        AAPI["/api/admin/model-config/*"]
        MCPC["/api/sessions/{sid}/mcp-apps/{sid}/calls"]
    end
    subgraph STORE["配置存储"]
        RS["RuntimeModelSettingsStore<br/>owner 维度"]
        PM["personal_models<br/>密钥（Go 加密）"]
    end
    subgraph EXEC["执行链路"]
        RP["resolve_profile"]
        PROV["_runner_provider"]
        CAT["/api/config/models"]
        GO["Go runner Provider"]
    end
    SP --> UAPI
    CFG --> UAPI
    CARD --> MCPC --> SRV["内置 MCP server"]
    SRV --> UAPI
    UAPI --> RS
    AAPI --> RS
    UAPI -.密钥.-> PM
    RS --> RP --> PROV --> GO
    RS --> CAT
```

## 4. 存储设计

### 4.1 Store owner 化

`RuntimeModelSettingsStore` 当前固定读写 `PLATFORM_USER_ID`（`runtime_model_config.py:246,326`）。改为接受 owner 参数，默认值保持 `PLATFORM_USER_ID`：

```python
class RuntimeModelSettingsStore:
    def has_saved_config(self, *, owner: str = PLATFORM_USER_ID) -> bool
    def load_settings(self, fallback: EngineConfig, *, owner: str = PLATFORM_USER_ID) -> RuntimeModelSettings
    def save_settings(self, settings: RuntimeModelSettings, *, owner: str = PLATFORM_USER_ID) -> None
    def _read_raw(self, *, owner: str = PLATFORM_USER_ID) -> str | None
```

默认参数保证 `admin_model_config.py` / `admin_model_probe.py` 的所有现有调用点行为不变，无需改动。

用户级配置写入 `user_preferences(user_id=auth.user_id, key="llm.runtime_config")`，与管理员配置（`PLATFORM_USER_ID`）天然隔离。

`RuntimeModelSettings` 的 v2 payload 结构、`_settings_from_v2_payload`、`_provider_from_payload`、`_override_from_payload` 全部复用，不新增字段编码。

### 4.2 密钥仍归 Go

`personal_models` 表保留，只承担密钥存储与出站代理：

```sql
-- 现状，本期不改结构
personal_models(user_id, id, base_url, model, encrypted_key, context_window)
```

- 配置页保存服务商时，先写 `RuntimeModelSettings`（`service_override.api_key` 留空），再调用 Go 的密钥写入接口。
- `resolve_profile` 需要密钥时，走现有内部接口 `POST /api/internal/runner/personal-models/resolve`（`personal_models.py:23`）。
- 多个模型共用一个服务商密钥时，`personal_models.id` 用 `providerId` 作为记录键，`model` 列填该服务商的第一个模型名以满足既有 AAD 绑定；模型名变更时重写该行。

`personal_models.model` 参与 AAD 绑定（`store.go:46` `binding()`），不能删除该列。

### 4.2.1 preview 环境核实（2026-11-18）

在 preview 环境（`box-ba` 容器，SQLite `/app/workspace/.sessions.db`）核实：

```
personal_models 表：EXISTS
用户数：90
personal_models 行数：0
```

结论：表已由既有迁移创建，但没有任何用户配置过个人模型。因此：

- 下线 `personal::` 前缀不需要数据迁移。
- **不需要新增建表迁移**，但若调整列结构仍必须写迁移——SQLite 旧库由 `create_all` 先按当前 metadata 建表，迁移需按 `f3d21c8a9b57_feedback_page_url.py` 的做法先检查列是否存在。
- preview 该部署 `BLADE_AGENT_DATABASE_URL` 为空，使用 SQLite；生产使用 PostgreSQL，表结构改动仍需在 PG 上验证。

### 4.3 模型标识

下线 `personal::`。用户模型使用 `make_model_config_id(provider_id, model_id)`（`runtime_model_config.py:222`）产出的 `providerId::modelName`，与管理员一致。

需要同步修改的五处前缀判断：

| 文件 | 改动 |
|---|---|
| `server/personal_models.py:17` | 删除 `PREFIX` |
| `server/model_request.py:9` | 改为按 owner 查配置判断是否个人模型 |
| `server/model_catalog.py:417` | 删除 `startswith("personal::")` |
| `server/deps.py:898,921` | 同上 |
| `server/routes/sessions.py:2188` | 同上 |
| `ba/internal/host/userprefs/personal_models.go:5` | 删除 `PersonalModelPrefix` |
| `ba/internal/server/chat_input_model.go:57` | 同上 |

判断"是否个人模型"改为查询该 owner 的 `RuntimeModelSettings.providers`，不再依赖字符串前缀。

## 5. 执行链路

### 5.1 合并 `_runner_provider`

删除 `internal_runner.py:393-402` 的提前 return，个人模型走与管理员相同的方言解析。

安全性不受影响：受限传输由 `model_auth_mode == "personal_key"` 在 Go 侧决定（`llm/client.go:464-471`、`personal_transport.go:48`），与 provider 结构无关。

合并后个人模型自动获得：`enable_thinking`、`thinking_params`、`reasoning_fallbacks`、`requires_reasoning_replay`、`supports_vision`、`vision_override_epoch`、`tool_result_image_mode`、`max_tokens`、`temperature`、`top_p`、`tool_choice`、`supports_stream_usage`。

### 5.2 `resolve_profile` 读配置

`personal_models.resolve_profile` 改为：

1. 用 owner + 模型 ID 读 `RuntimeModelSettings`，取对应 `RuntimeProviderSpec` 与 `RuntimeModelOverride`。
2. 用 `merge_model_config(provider.service_config, override.request_params())` 生成 `EngineConfig`。
3. 调 `create_profile()` 得到 `LLMProfile`。
4. 填入 `api_base` / `api_key` / `model_auth_mode="personal_key"`。
5. 设置 `model_capabilities_resolved=True`，让 `build_multimodal_policy`（`host/orchestrator/multimodal_policy.py:46`）与 `_profile_supports_image_input`（`host/llm/client.py:368`）跳过远程 `/models` 查询。

第 5 步的语义是「用户设置优先，不再远程推断」，不是「图片输入恒为可用」。两个开关仍然生效：

- `supports_vision=False` 时，`multimodal_policy.py:42` 先返回 `source="config"` 并关闭图片输入。用户关掉图片就无法使用，与管理员配置行为一致。
- `supports_vision=True` 时直接信任用户设置，不发出 `/models` 查询。
- `is_model_marked_text_only` 的运行时标记（`multimodal_policy.py:44`）仍然优先于用户设置，该标记来自真实请求失败，不允许被配置覆盖。

代价：用户若把不支持图片的模型标成支持，请求会被服务端拒绝，届时由运行时把该模型写入文本-only 标记。这个失败是可恢复的，不需要额外校验。

### 5.3 目录响应

`ba/internal/server/runtime_config.go:324-334` 的 `appendPersonalModels` 改为：

- 不再写死 `thinkingAvailable: false`。
- 向 Python 的 `get_models_config` 请求当前用户模型选项，或由 Go 读用户级 `RuntimeModelSettings` 计算 `thinkingAvailable` / `reasoningLevels` / `defaultReasoningLevel` / `supportsImage`。
- 计算口径与 `routes/config.py:342-364` 的 `_build_runtime_models_config` 保持一致，避免两处判定分叉。

选择：Go 直接复用 Python 已算好的选项，避免在 Go 里重写方言解析。具体做法是 `runtime_config.go` 在拼接个人模型时调用 Python 的 `/internal/runner/model-options?owner=`，由 Python 返回该用户模型的选项条目。

## 6. API 设计

### 6.1 用户级模型配置路由

新增 `/api/users/me/model-config/*`，与管理员路由同构，差异只有鉴权与 owner：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/users/me/model-config` | 读取当前用户配置集合 |
| POST | `/api/users/me/model-config/providers` | 新建服务商 |
| PUT | `/api/users/me/model-config/providers/{id}` | 修改服务商 |
| DELETE | `/api/users/me/model-config/providers/{id}` | 删除服务商（前端用，工具不给） |
| POST | `/api/users/me/model-config/models` | 新建模型 |
| PUT | `/api/users/me/model-config/models/{id}` | 修改模型 |
| DELETE | `/api/users/me/model-config/models/{id}` | 删除模型（前端用，工具不给） |
| POST | `/api/users/me/model-config/candidates` | 读取服务商模型列表 |
| POST | `/api/users/me/model-config/test` | 连通性测试 |
| POST | `/api/users/me/model-config/probe-suite` | 探测 |

实现方式：把 `admin_model_config.py` / `admin_model_probe.py` 的路由函数改为接受 `owner` 注入的依赖，管理员路由注入 `PLATFORM_USER_ID`，用户路由注入 `auth.user_id`。不在用户侧复制路由实现。

限制：

- 用户不能修改 `admin_default_model_id`。
- 用户不能引用其他 owner 的 provider。
- 每个用户的 `providers` 数量上限 8，`models` 总计上限 50。
- 用户级 `service_override.base_url` 不放开现有的公网 HTTPS 限制。

### 6.2 密钥写入

用户级保存服务商时，密钥不走 `service_override.api_key`（该字段留空），而是调用 Go：

```
PUT /api/users/me/personal-models/{provider_id}/key   （改造现有接口，键改为 providerId）
```

管理员路由的 `_catalog_auth`（`admin_model_config.py`）增加 `personal_key` 分支，从 Go 内部接口取明文，供 `test` / `candidates` / `probe-suite` 使用。

### 6.3 旧接口下线

删除 `go_schema.py:735-757` 的四个声明与 `server.go:243-246` 的路由注册。保留的密钥接口见 6.2。

## 7. 内置插件

### 7.1 包结构

```
builtin/plugins/model-settings/
  plugin.json     # extensions.cn.com.bladeai.agent: {display_name: "模型设置"}
  mcp.json        # mcpServers.models → streamable-http，指向 BA 内部端点
  server.py       # stdio/HTTP MCP server，转发到 /api/users/me/model-config/*
  tools.json      # 工具定义快照
  ui/config.html  # MCP App，使用 @modelcontextprotocol/ext-apps
```

清单格式对齐 `builtin/plugins/knowledge-library/plugin.json`：`extensions["cn.com.bladeai.agent"]` 下只放 `display_name`，不新增 BA 扩展键。

内置插件注册方式对齐 knowledge-library：`store.go:726` `withBuiltinKnowledge` 的同类函数把它加入每个会话的已选插件列表，`server.go` 注册内置 server 源，`app.py:1148` 注册 server 脚本路径。

### 7.2 工具

| 工具 | 参数 | 行为 |
|---|---|---|
| `list_providers` | 无 | 列出当前用户服务商与模型，**不返回密钥** |
| `test_connection` | `base_url`, `api_key?`, `model` | 请求 `${base_url}/models` 与一次最小 chat 请求，返回可用性 |
| `save_provider` | `base_url`, `api_key?`, `model`, `max_tokens?`, `supports_image?` | 先内部校验，写配置与密钥 |
| `open_setup` | `base_url?`, `model?` | 返回 `_meta.ui.resourceUri = ui://model-settings/config`，预填已知字段 |

工具说明中明确：收到 API Key 后保存并提示「密钥已进入本次对话记录，如需更换请在设置 → 我的模型 中操作」。

`save_provider` 在写库前必须调用与 `test_connection` 相同的校验，校验失败直接返回错误，不写任何配置。

### 7.3 卡片

`ui/config.html` 通过 `AppBridge` 的 `callTool` 提交，走现有的 `mcp-apps/{source_id}/calls` → `MCPAppResources.call_tool` → MCP server。**不新增任何通道。**

卡片内提交密钥与对话内提交密钥等价，直接作为 `callTool` 参数传递。本期不额外处理留档明文。

## 8. 前端

### 8.1 设置页简单配置

`SettingsDialog` 的「我的模型」tab 保留 dialog 形态，字段改为：

- 服务地址（含 `/v1` 提示）
- API Key
- 最大回复长度
- 是否支持图片
- 每行一个「完整配置」按钮 → `navigate(/settings/models/${providerId})`

### 8.2 完整配置页

新增路由 `/settings/models/:providerId`（`route-loaders.tsx` + `App.tsx`），页面组件复用：

- `ModelCatalogSidebar`（该服务商下的模型列表）
- `ModelEditor` 的三个分页：基本能力、思考与请求、兼容
- `ModelInspectorPanel` 作为探测结果展示

`ModelConfigPanel` 抽出 `apiClient` 注入点，管理员传入 `/api/admin/model-config`，用户传入 `/api/users/me/model-config`。组件内部不判断身份。

### 8.3 目录刷新

保存后 invalidate `MODEL_CONFIG_QUERY_KEY`（`use-model-preferences.ts:16`）。对话输入框每 30 秒轮询该 key，因此需求 1.6 / 2.6 的 30 秒口径成立。

## 9. 测试策略

| 层 | 用例 |
|---|---|
| Go store | owner 隔离、密钥加解密、`personal_models` 与 `RuntimeModelSettings` 一致性 |
| Go 目录 | 个人模型项的 `thinkingAvailable` / `reasoningLevels` / `supportsImage` 与用户配置一致 |
| Python 路由 | 用户级路由只影响本 owner；越权引用他人 provider 返回 404 |
| Python 执行 | `_runner_provider` 对个人模型产出完整 provider spec；思考参数与关闭方式进入请求体 |
| Python 多模态 | `supports_vision` 为真时允许图片；为假时工具只返回文本占位；个人模型不发出 `/models` 查询 |
| 插件 | `test_connection` 失败时不写库；`save_provider` 密钥生效；工具不提供删除 |
| 前端 | 简单配置保存后目录刷新；完整配置页深链；无权限 providerId 显示不存在 |
| 端到端 | 真实存储 + runner + 工具路由：配置 → 对话 → 思考档位可见 → 请求带思考参数 |

## 10. 安全考虑

- 用户密钥继续由 Go 加密，配置存储不含密钥。管理员 `_catalog_auth` 的 `personal_key` 分支只对持有该 owner 身份的请求开放。
- 出站地址限制（https、443、公网 IP）不变。
- 用户级路由不得读写 `admin_default_model_id`，不得让平台默认模型指向用户模型。
- 用户级 providers/models 有数量上限，避免单用户耗尽存储。
- 删除服务商时同步清理该 owner 的密钥记录与首选模型引用。

## 11. 风险与取舍

| 风险 | 处理 |
|---|---|
| `appendPersonalModels` 在 Go 拼接目录项，容易漏改 | 改为向 Python 请求选项，不在 Go 重写方言解析 |
| `personal_models.model` 参与 AAD 绑定，改结构会破坏已有密文 | 不删该列，多模型场景用 provider 首个模型名占位 |
| 用户级路由复用管理员实现，权限边界容易松 | owner 由依赖注入决定，路由函数内部不接受 owner 参数 |
| 用户把不支持图片的模型标成支持 | 接受。请求失败后由运行时写入文本-only 标记，标记优先于用户设置 |
| 密钥进入对话记录与 MCP 留档 | 已知取舍，工具说明中提示用户可更换 |
| 一个 PR 体积过大 | 按任务拆 commit，PR 描述列出非目标 |

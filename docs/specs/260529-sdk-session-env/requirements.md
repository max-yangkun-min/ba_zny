# 需求文档

## 简介

当前 SDK（Python `agent-kit-python` 与前端 TypeScript `@blade-hq/agent-kit`）在创建 session 时无法注入自定义环境变量。需要新增能力：允许调用方在**创建 session 时注入一组环境变量**，并支持**后续修改**。这组环境变量的优先级**高于**平台已有的所有环境变量配置（admin 配的组织级、用户自己配的用户级），即会覆盖它们。

## 背景：现有环境变量机制

项目已有三层环境变量，合并优先级（低→高）为：

```
平台级(admin/__platform__桶)  <  用户级(global桶)  <  用户级(skill桶)  <  Blade CLI内置凭证  <  会话级runtime_env  <  LLM工具参数env
```

- **平台级 / 用户级**：持久化在 SQLite `user_env_bucket` 表。
- **Blade CLI 内置凭证**：`BLADE_API_URL` / `BLADE_API_TOKEN`，每次按当前用户即时计算，是 agent 回连后端的凭证。
- **`runtime_env`**：已存在的「会话级临时环境变量」，跟随每条 `chat:send` 消息携带、存内存、不持久化、语义为「带了就覆盖，没带就清空」，适合每条消息可能变化的即时动态值（如 `SEAT_IP`）。**本需求不改动它。**

本需求新增的 `session_env` 与 `runtime_env` 用途正交：`session_env` 是「创建时绑定、整个会话稳定、偶尔修改、需持久化」的配置。

## 关键决策

- **D-01**：新增**独立的 session 级持久化环境变量** `session_env`，保留 `runtime_env` 现有行为完全不动。
- **D-02**：`session_env` **持久化到 SQLite**——在现有 `sessions` 表（`SessionIndex`）通过 `_ensure_column` 平滑新增 `session_env TEXT` 列，以 JSON 存储。随 session 行删除自动清理，无需额外清理逻辑。
- **D-03**：合并优先级（低→高）为：
  ```
  平台级 < 用户global < 用户skill < Blade CLI凭证 < session_env < runtime_env < LLM参数
  ```
  `session_env` 排在 Blade CLI 凭证**之上**，即**允许覆盖包括 `BLADE_API_URL` / `BLADE_API_TOKEN` 在内的一切**（用户明确选择「允许覆盖一切」，覆盖系统凭证导致 agent 断连由调用方自负）。`runtime_env` 与 LLM 工具参数因更即时，仍可再覆盖 `session_env`。
- **D-04**：**修改语义为全量替换**——`PUT /api/sessions/{session_id}/env`，body 传完整 env map，整体覆盖旧值。
- **D-05**：**创建时注入**——`POST /api/sessions` 的请求体新增 `env` 字段（可选）。
- **D-06**：**Python + TS 两个 SDK 同步封装**：创建 session 支持传 env；新增独立的「设置 session env」方法。
- **D-07**：`session_env` 的**校验规则复用现有 `runtime_env` 的校验**（key 必须匹配 `^[A-Za-z_][A-Za-z0-9_]*$`、条数上限、key/value 长度上限、禁止 NUL），保持一致。

## 需求

### 需求 1 - 创建 session 时注入环境变量

**用户故事：** 作为 SDK 调用方，我想要在创建 session 时传入一组环境变量，以便该 session 的所有命令执行都能拿到这组变量。

#### 验收标准

1. 当调用 `POST /api/sessions` 时，如果请求体包含合法的 `env` 字段，那么系统应将其持久化到该 session，并在该 session 的工具执行中注入。
2. 当 `env` 字段缺省或为空时，系统应保持现有行为不变。
3. 当 `env` 字段含非法 key（不匹配命名正则）或超出条数/长度上限时，系统应拒绝请求并返回明确错误。

### 需求 2 - 修改已注入的环境变量

**用户故事：** 作为 SDK 调用方，我想要修改某个 session 已注入的环境变量，以便在会话进行中调整配置。

#### 验收标准

1. 当调用 `PUT /api/sessions/{session_id}/env` 并传入完整 env map 时，系统应**全量替换**该 session 的 `session_env`。
2. 当传入空 map 时，系统应清空该 session 的 `session_env`。
3. 当 session 不存在或调用方无权访问时，系统应返回相应错误。
4. 修改后的值应立即对后续工具执行生效，并在后端重启后仍然保留。

### 需求 3 - 优先级覆盖

**用户故事：** 作为 SDK 调用方，我想要我注入的环境变量覆盖平台和用户已有的同名配置，以便完全控制 session 的运行环境。

#### 验收标准

1. 当 `session_env` 与平台级、用户级、Blade CLI 凭证存在同名 key 时，系统应以 `session_env` 的值为准（覆盖前三者）。
2. 当 `runtime_env` 或 LLM 工具参数 env 与 `session_env` 存在同名 key 时，系统应以 `runtime_env` / LLM 参数为准（它们仍可覆盖 `session_env`）。

### 需求 4 - 两个 SDK 同步支持

**用户故事：** 作为使用 Python 或前端 TS SDK 的开发者，我想要通过 SDK 方法注入和修改 session env，以便不必手写 REST 调用。

#### 验收标准

1. Python SDK 的 `create_session` 支持传入 `env`，并新增设置 session env 的方法。
2. 前端 TS SDK 的创建 session 接口支持传入 `env`，并新增设置 session env 的方法。
3. 两个 SDK 的类型定义与后端 schema 保持一致（前端类型由 codegen 校验无 diff）。

# 需求文档

## 简介

当前 TypeScript SDK 的 `headless.run()` 会在内部创建会话并执行一次性任务，但成功返回值只包含业务结果，不包含 `session_id`。外部系统如果需要在运行过程中订阅事件、在运行后查询历史、查看 LLM payload 调试日志，必须先知道本次运行对应的会话。

本需求为 headless 外部调用增加可观测运行入口：调用方可以在运行前获得或指定 `session_id`，并基于该会话获取实时事件、最终结果和事后调试信息。该能力面向程序化集成方，不改变现有 Web 交互式会话行为。

## 需求

### 需求 1 - 外部调用方可在运行前获得会话

**用户故事：** 作为外部系统调用方，我想在 headless 运行开始前获得本次运行对应的 `session_id`，以便订阅实时事件并把运行记录关联到我的业务对象。

#### 验收标准

1. 当调用方创建 headless 运行时，系统应该在任务实际开始前向调用方提供 `session_id`。
2. 当调用方已经有目标会话时，系统应该允许调用方在该 `session_id` 上发起 headless 运行。
3. 当调用方没有目标会话时，系统应该允许调用方创建新会话并使用新会话发起 headless 运行。
4. 当系统返回 `session_id` 时，该值应该可直接用于现有 `session:subscribe`、`chat:send`、`GET /api/sessions/{session_id}/messages` 和 payload log API。
5. 当会话创建失败或调用方无权访问指定会话时，系统应该返回明确错误，不应该启动 headless 运行。

### 需求 2 - SDK 提供 session-first 的 headless 入口

**用户故事：** 作为 SDK 调用方，我想用明确的 session-first API 发起 headless 运行，以便在运行期间稳定收集 trace。

#### 验收标准

1. 当调用方使用 TypeScript SDK 时，SDK 应该提供在指定 `session_id` 上执行 headless 任务的入口。
2. 当调用方使用该入口时，SDK 应该复用现有 Socket.IO headless 执行链路，不应该新增 REST 同步执行端点。
3. 当调用方传入 `output_schema` 时，SDK 应该把该 schema 透传到 `chat:send.output_schema`。
4. 当调用方传入 `model` 时，SDK 应该把该模型配置用于本次 headless 运行。
5. 当运行完成时，SDK 应该返回与现有 `headless.run()` 一致的业务结果解析行为。
6. 当运行失败、超时或收到 `system:error` 时，SDK 应该返回明确错误，并保留可用于排查的 `session_id` 信息。

### 需求 3 - 保留便捷创建并返回 session 的入口

**用户故事：** 作为只需要一次性调用的外部系统，我想继续使用一个便捷 API 完成创建会话、执行任务和拿结果，同时获得 `session_id`，以便运行后查询历史和调试日志。

#### 验收标准

1. 当调用方使用便捷 headless API 且未指定会话时，SDK 应该自动创建会话并发起 headless 运行。
2. 当便捷 API 成功完成时，返回值应该同时包含 `session_id` 和业务结果。
3. 当便捷 API 失败时，错误信息应该尽可能包含已创建的 `session_id`，以便调用方事后查询失败原因。
4. 当便捷 API 返回 `session_id` 后，调用方应该能通过现有 REST API 查询该会话的历史投影和 LLM payload 日志。
5. 当调用方只使用现有 `headless.run()` 时，现有返回值和异常行为应该保持兼容。

### 需求 4 - 外部可获取实时运行 trace

**用户故事：** 作为外部系统调用方，我想在 headless 运行过程中接收实时事件，以便展示进度、记录工具调用过程和及时发现失败。

#### 验收标准

1. 当调用方在运行前订阅 `session_id` 时，系统应该向该订阅方发送本次 headless 运行的 `turn:start`、`turn:patch`、`turn:end` 和 `chat:end` 事件。
2. 当事件属于指定会话时，事件 payload 应该包含或可由订阅上下文确定 `session_id`。
3. 当 headless 运行完成时，`chat:end` 应该包含最终状态；成功时包含业务结果，失败时包含可诊断错误。
4. 当多个 headless 运行并发执行时，调用方应该能按 `session_id` 区分事件归属。
5. 当调用方取消订阅时，系统不应该继续向该连接发送该会话的后续事件。

### 需求 5 - 外部可获取运行后的历史和 LLM 调试信息

**用户故事：** 作为外部系统调用方，我想在 headless 运行结束后通过 API 获取完整历史和 LLM 请求信息，以便审计、复盘和问题排查。

#### 验收标准

1. 当调用方拥有某个 `session_id` 的访问权限时，调用方应该能通过 `GET /api/sessions/{session_id}/messages` 获取该会话的 TurnProjection 历史。
2. 当调用方拥有某个 `session_id` 的访问权限时，调用方应该能通过 `GET /api/sessions/{session_id}/payloads` 获取该会话的 LLM payload 摘要。
3. 当调用方拥有某个 payload 的访问权限时，调用方应该能通过 `GET /api/sessions/{session_id}/payloads/{payload_id}` 获取完整请求和响应摘要。
4. 当同一会话内存在多次 headless 运行时，payload 详情应该提供可区分单次运行的标识。
5. 当调用方无权访问会话或 payload 时，系统应该返回访问错误，不应该泄露会话是否属于其他用户。

### 需求 6 - 单次运行标识可用于关联 payload

**用户故事：** 作为需要审计多次运行的外部系统，我想区分同一会话内的不同 headless 运行，以便把最终结果、事件和 LLM payload 对齐。

#### 验收标准

1. 当一次 headless 运行开始时，系统应该为本次运行生成稳定的运行标识。
2. 当本次运行产生 LLM payload 日志时，payload 详情应该包含该运行标识。
3. 当本次运行结束时，最终事件或 SDK 结果应该能让调用方获得该运行标识，或能通过 `session_id` 查询到与本次运行对应的 payload。
4. 当同一 `session_id` 连续发起多次 headless 运行时，系统应该能区分每次运行产生的 payload。
5. 当运行标识暂时只用于调试关联时，命名和文档应该避免让业务用户误解为可编辑的业务编号。

### 需求 7 - 兼容现有 headless 和交互式行为

**用户故事：** 作为产品维护者，我想新增外部 trace 能力时不破坏现有调用方和 Web 用户，以便功能可以平滑上线。

#### 验收标准

1. 当现有调用方继续使用 `headless.run(prompt, options)` 时，成功返回值和错误行为应该保持兼容。
2. 当 Web 端普通聊天未开启 headless 时，现有事件序列、工具审批、暂停行为和历史加载结果应该保持不变。
3. 当新增 SDK 入口时，文档应该明确区分“便捷一次性调用”和“session-first 可观测调用”的使用场景。
4. 当新增或调整事件路径时，系统应该同时验证流式事件和 REST 历史加载的一致性。
5. 当实现涉及 core、host、server 或 web 共享代码时，应该遵守现有文件规模、命名和测试约定。

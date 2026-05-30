# 实现反思

## 关键结论

- 本次实现基本严格落在 D-01 ~ D-09 范围内：复用 Socket.IO、headless 作为 `chat:send` 一次性选项、动态 `submit_result`、自动审批、工具裁剪、两端 SDK helper、强制 `err_msg` 与软重试均已覆盖。
- 未发现值得立刻动手的代码质量问题。现有新增抽象（`terminal_tools`、`on_no_tool_call`、`SubmitResultToolProvider`、`HeadlessResource` / `HeadlessRunner`）都对应明确需求，没有明显过度抽象。
- 未发现超范围实现：没有新增 REST 同步端点，没有新增 mode/solution，没有污染全局 builtin 工具集。

## D-01 ~ D-09 核对

| 决策 | 结论 |
|---|---|
| D-01 Socket.IO + SDK helper | 已实现。server 只透传 `headless` / `output_schema`，TS/Python SDK 都提供 `headless.run()`。 |
| D-02 请求级选项 | 已实现。未新增 mode/solution，host 在请求级装配 headless 行为。 |
| D-03 `submit_result` terminal tool | 已实现。core 通过 `terminal_tools` 返回 `terminal_payload`，校验失败不终止。 |
| D-04 executing + 自动审批 + 不暂停 | 已实现。headless 下 host 使用 `AutoApproveToolApproval`，并把 `pause_on_tools` 置空。 |
| D-05 `output_schema` 可选 | 已实现。有 schema 时按调用方字段 + `err_msg`；无 schema 时使用 `result` + `err_msg`。 |
| D-06 禁问用户 / 禁子智能体 | 已实现。headless 工具过滤排除 `builtin:AskUserQuestion` 与 `fork:Agent`。 |
| D-07 两端 SDK | 已实现。TS 与 Python helper 都覆盖成功、失败、超时语义。 |
| D-08 强制 `err_msg` | 已实现。schema 构造强制覆盖/注入字符串 `err_msg` 并加入 required。 |
| D-09 未交付软重试 | 已实现。core 暴露 `on_no_tool_call`，host 闭包控制 2 次提示上限，耗尽后返回失败结果。 |

## 质量与架构观察

- core 改动保持通用：`terminal_tools` 与 `on_no_tool_call` 不绑定 headless 业务，边界合理。
- host 是正确装配点：审批、暂停、工具裁剪、动态工具、提示词与失败兜底都集中在 orchestrator，server 没有业务分叉。
- `SubmitResultToolProvider` 是 per-request provider，没有污染全局工具注册表，符合 D-03/D-07 的隔离要求。
- SDK helper 的错误语义清晰：`status=failed`、`system:error`、`err_msg`、超时都会抛错。

## 验证结果

- 通过：`uv run pytest` 定向 headless 相关 20 个 Python 用例。
- 通过：`cd web/packages/agent-kit && pnpm vitest run tests/blade-client.test.ts`，26 个 TS SDK 用例。
- 残余：较宽的 Python 验证命令包含 8 个非 headless 断言失败，集中在 tracing headers、`memory:inject` 事件名、`system:error` 是否携带 `session_id`、Casdoor registry token 断言。这些失败未指向本次 headless 实现路径，按约束未修改无关代码或测试。

## 是否修复

本轮没有提交修复。原因是未发现真正值得修改的 headless 缺陷；可疑点均属于理论风险或非本次 scope 的既有测试断言差异。

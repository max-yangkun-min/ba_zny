# 需求文档

## 简介

对 blade-agent 进行一劳永逸的架构重构，将当前的 God Object 单体架构拆分为三包分层架构（core/host/server），建立稳定的架构边界，使后续功能迭代不需要再做架构级改动。

## 需求

### 需求 1 - 三包分层架构

**用户故事：** 作为开发者，我想要清晰的模块边界和分层依赖，以便修改一个功能时不需要理解整个代码库

#### 验收标准

1. 系统应该拆分为三个独立包：`blade-agent-core`（协议+运行时循环）、`blade-agent-host`（所有具体实现）、`blade-agent-server`（HTTP/WS 传输+投影）
2. `core` 包不应依赖任何外部库（除 pydantic），不包含 SQLite/JSONL/HTTP/Docker 等具体实现
3. `core` 包代码量应控制在 300-500 行
4. 依赖方向应严格为 `core ← host ← server/tui`，不允许反向依赖
5. `tui` 包应依赖 `host` 而非 `server`

### 需求 2 - 协议驱动设计

**用户故事：** 作为开发者，我想要通过协议（Protocol）定义核心契约，以便新增实现（如远程沙盒、新工具源）时不需要修改核心代码

#### 验收标准

1. 系统应定义以下 core 协议：`ToolProvider`、`ToolApproval`、`CommandRunner`、`FileSystem`、`SkillRunner`、`HistoryStore`、`LLMClient`
2. `HistoryStore` 应为纯存储协议（append/entries/checkout/branches），不包含 LLM 上下文构建、UI 投影、mode 推断等产品语义
3. `LLMClient` 应为无状态协议，模型/思考模式切换通过 per-request `LLMRequestConfig` 传入
4. 执行能力应拆为三个 capability protocol（`CommandRunner`、`FileSystem`、`SkillRunner`），实现者按能力组合
5. 所有协议应标记为 provisional，在 Projection 验证完毕后 freeze

### 需求 3 - 统一工具注册

**用户故事：** 作为开发者，我想要一个统一的工具注册表，以便添加新工具只需实现协议并注册，而不是在多处修改代码

#### 验收标准

1. 系统应提供 `ToolRegistry`，管理多个 `ToolProvider`，支持动态注册/注销
2. 工具名应使用全局唯一命名空间（内置工具无前缀，外部工具带 `provider:tool_name` 前缀），注册时检测冲突
3. `ToolSpec` 应包含 `display_name`（中文展示名）
4. `agent_loop` 内部全部使用全局唯一名，名称转换只在 `ToolRegistry.to_llm_schema()` 和 `resolve_from_llm()` 两个边界点发生
5. 现有 LangChain `@tool` 函数应通过 `LangChainToolAdapter` 适配，保留 `langchain_runner.py` 子进程隔离

### 需求 4 - Projection 投影模型

**用户故事：** 作为前端开发者，我想要后端提供稳定的 UI 投影，以便前端只做渲染而不需要重建运行时语义

#### 验收标准

1. 系统应提供 `ProjectionBuilder`，将运行时事件流转换为 `TurnProjection`
2. `TurnProjection` 应包含 `sequence`（序号）、`turn_id`、`loop_id`（sub-agent 归属），支持乱序检测和路由
3. `ContentBlock.type` 应包含 `planning_enter`、`planning_exit`、`plan_status` 等 planning 语义
4. Socket.IO 应从 ~15 种低层事件简化为 `turn:start`/`turn:patch`/`turn:end` 三种投影事件
5. REST 历史 API 和流式通道应产出相同结构的 `TurnProjection`（流式含中间态，历史只含最终态）
6. `tui` 和 `web` 都应消费 `TurnProjection`，不存在第二套 UI 语义载体
7. 前端 store 应移除 delta 累积、tool call merge、消息归并等运行时重建逻辑

### 需求 5 - Prompt 构建管道

**用户故事：** 作为开发者，我想要集中管理分散在多个文件中的 prompt 构建逻辑，以便理解和修改 prompt 只需查看一处

#### 验收标准

1. 系统应提供 `PromptBuilder`，支持 7 层带优先级、缓存标记和 transient 标记的 prompt 构建
2. 可缓存层（base_prompt、tool_guidance）应输出 `stable_prefix_length` 用于 API prompt cache
3. transient 层（mode_constraint、date_reminder、auto_search）应注入 user message 而非 system prompt

### 需求 6 - 运行时控制

**用户故事：** 作为用户，我想要能随时中断 agent、从任意状态分叉、在后台运行 agent

#### 验收标准

1. `ChatOrchestrator` 应持有 per-session 的 running task，`stop(session_id)` 能取消指定会话而不影响其他会话
2. agent 应能脱离网页在纯 server 模式下后台运行（NullEventHandler），结果通过 REST API 查询
3. `HistoryStore` 的所有读 API 应显式接收 `branch_tip` 参数，不依赖可变 `leaf_id`
4. `list_checkpoints()` 应支持 `CheckpointGranularity`（user_message/tool_call/any）
5. `ModePolicy` 应在 host 层定义（非 core），core 的 `agent_loop` 只接收具体行为参数

### 需求 7 - LLM 运行时切换

**用户故事：** 作为用户，我想要在对话过程中切换模型和思考模式，且不影响其他会话

#### 验收标准

1. 模型和思考模式切换应通过 per-request `LLMRequestConfig` 传入，`LLMClient` 本身无状态
2. 不同 provider 的思考字段差异（OpenRouter/Qwen/Z-AI/SGLang）应在 `LLMClient` 实现层封装

### 需求 8 - 测试覆盖

**用户故事：** 作为开发者，我想要每个模块都有单元测试，以便重构后能快速发现回归

#### 验收标准

1. 每个迁移阶段完成时，该阶段涉及的所有协议和实现应有对应的单元测试
2. `agent_loop` 应有 mock 测试覆盖：正常完成、max_turns 停止、pause 工具暂停、CancelledError 中断
3. `ToolRegistry` 应有测试覆盖：注册冲突检测、命名空间转换
4. `ProjectionBuilder` 应有流式/历史一致性测试
5. `PromptBuilder` 应有层优先级排序和 cacheable/transient 分离测试

### 需求 9 - 跨平台兼容

**用户故事：** 作为开发者，我想要项目能在 Windows 上开发运行

#### 验收标准

1. core 协议层应完全跨平台
2. host 实现层应使用 `pathlib.Path` 而非字符串拼接路径
3. `LocalSandboxProvider` 应根据 `sys.platform` 选择 shell（bash/cmd/powershell）

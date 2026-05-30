# 需求文档 — SDK 干活模式（Headless 一次性执行）

## 简介

对外发布的 SDK 模式广受欢迎后，越来越多调用方希望把 Blade Agent 接口当成「一个智能 API」来用：**给一段输入 → 智能体自动干完活 → 返回一个结果**，整个过程不需要人介入、不需要多轮交互。部分调用方还要求结果是**符合自己定义的 JSON Schema 的结构化 JSON**，便于程序直接消费。

本功能在现有 Socket.IO 交互链路上新增一种「干活模式」（headless / 一次性执行）：调用方通过 `chat:send` 携带 `headless` 开关与可选的 `output_schema`，智能体以执行模式（executing）自动跑到完成，最终通过内置的 `submit_result` 工具产出结果，作为本次会话的最终事件吐出；两端 SDK（TypeScript 与 Python）各提供一个 `run(prompt, schema?)` helper，把底层 socket 细节封装起来，让调用方一行代码拿到最终结果。

本模式主要面向 SDK 调用方（程序化集成），不改变现有交互式产品的行为。

## 关键决策

> 以下决策已与需求方在两轮访谈中对齐，作为设计与实现的硬约束。

- **D-01 交互通道**：复用现有 **Socket.IO** 流式链路，**不新增 REST 同步执行端点**。干活模式通过 `chat:send` 增加 `headless`、`output_schema` 参数触发。两端 SDK 提供 `run(prompt, schema?)` helper，内部封装 socket 订阅与最终结果提取，调用方无感知 socket 细节。
- **D-02 挂载方式**：headless 是 `chat:send` 的**一次性执行选项**，正交于 mode 与 solution，**不新建 mode、不新建 solution**。任何 solution 都可以被以 headless 姿势调用。
- **D-03 结构化输出机制**：通过**内置 `submit_result` 工具**实现。该工具的入参 schema 由调用方传入的 `output_schema` 动态决定；智能体调用 `submit_result` 即视为「交付结果」，其入参作为最终结构化结果产出，并据此终止 agent loop。**不依赖底层模型的 `response_format` 原生能力**。
- **D-04 行为与审批**：复用现有 **executing mode**；headless 下对工具一律**自动批准**（`AutoApproveToolApproval`），且**不在任何工具上暂停**（`pause_on_tools` 清空），保证一路跑到完成；提示词追加 headless 约束段（说明当前为执行模式、不允许向用户提问、不允许把话说给用户听、干完必须调用 `submit_result`）。
- **D-05 `output_schema` 可选**：传入时 `submit_result` 按该 schema 校验并返回结构化 JSON；不传时 `submit_result` 接收一个 `result` 文本字段，返回自由文本结果。两种情况都是 headless「一次干完」。
- **D-06 工具裁剪（禁问用户 + 禁子智能体）**：headless 下从工具集中**硬性移除**两类工具——① `AskUserQuestion` 等「问用户 / 等用户输入」类工具；② `Agent` / `fork` 等「创建子智能体」类工具（避免在干活模式下派生子智能体）。智能体压根看不到这些工具，只能自行在主循环里干活，并在信息不足时通过 `submit_result` 的 `err_msg` 说明。
- **D-07 SDK 覆盖范围**：本次同时交付 **TypeScript SDK（`@blade-hq/agent-kit`）** 与 **Python SDK（`agent-kit-python`）** 的 headless helper。Python SDK 当前是 REST 客户端，需为其引入 socket.io 客户端依赖以支持本模式。
- **D-08 强制 `err_msg` 字段**：`submit_result` 的入参 schema 中，系统**强制注入**一个 `err_msg`（字符串）字段。智能体成功完成任务时 `err_msg` 写空字符串 `""`；需要报告「无法完成 / 出错」时把原因写入 `err_msg`。调用方的 `output_schema` **无需自行声明** `err_msg`，由系统自动合并；最终结果 = 调用方字段 + `err_msg`。
- **D-09 未交付软重试**：headless 下若智能体产出纯文本（无 tool call）而**未调用** `submit_result` 就要自然结束，系统应**自动追加一条提示**（要求其调用 `submit_result` 工具来交付并退出）并**再运行一轮**；设置重试上限，超过上限按失败处理（通过带 `err_msg` 的终止事件返回失败原因）。该软重试为 headless 通用行为（不区分是否传入 `output_schema`）。

## 需求

### 需求 1 — 通过 `chat:send` 触发干活模式

**用户故事：** 作为 SDK 调用方，我想在一次 `chat:send` 中声明「这是一次干活请求」，以便智能体自动跑完并返回结果，而不是进入多轮交互。

#### 验收标准

1. 当 `chat:send` 携带 `headless = true` 时，那么系统应该以 headless 干活模式执行本次会话。
2. 当 `chat:send` 未携带 `headless` 或 `headless = false` 时，那么系统应该保持现有交互式行为完全不变。
3. 当处于 headless 模式时，如果 `chat:send` 同时携带 `output_schema`，那么系统应该把该 schema 作为本次 `submit_result` 工具的入参 schema。
4. 当处于 headless 模式时，系统应该以 executing mode 运行，并对所有工具调用自动批准、不在任何工具处暂停。

### 需求 2 — 内置 `submit_result` 结果交付工具

**用户故事：** 作为 SDK 调用方，我想让智能体在干完活时以明确的方式交付结果，以便我能稳定地拿到「最终产物」而不是夹杂在中间输出里。

#### 验收标准

1. 当处于 headless 模式时，那么系统应该向智能体注入一个名为 `submit_result` 的内置工具。
2. 当调用方传入了 `output_schema` 时，那么 `submit_result` 的入参 schema 应该等于「该 `output_schema` 合并系统强制注入的 `err_msg` 字段」。
3. 当调用方未传入 `output_schema` 时，那么 `submit_result` 应该接收一个名为 `result` 的文本字段，外加系统强制注入的 `err_msg` 字段。
4. 当 `submit_result` 的入参 schema 被构造时，那么系统应该始终包含一个 `err_msg`（字符串）字段，并在工具说明中告知智能体：成功时写空字符串，出错/无法完成时写入原因。
5. 当智能体调用 `submit_result` 时，那么系统应该把其入参作为本次会话的最终结果，并终止 agent loop。
6. 当 `output_schema` 存在且智能体提交的入参不符合该 schema 时，那么系统应该向智能体返回校验错误（让其修正后重新提交），而不是直接失败返回。
7. 当非 headless 模式时，那么系统不应该向智能体暴露 `submit_result` 工具。

### 需求 3 — 最终结果作为最后一个事件吐出

**用户故事：** 作为 SDK 调用方，我想在 socket 流的末尾收到一个明确的「最终结果」事件，以便程序据此结束等待并取用结果。

#### 验收标准

1. 当智能体调用 `submit_result` 并交付结果后，那么系统应该通过 socket 发出一个携带最终结果的终止事件（最后一个事件）。
2. 当 `output_schema` 存在时，那么该终止事件携带的结果应该是符合该 schema 的结构化 JSON。
3. 当 `output_schema` 不存在时，那么该终止事件携带的结果应该是 `submit_result` 接收到的文本。
4. 当 headless 会话结束时，那么流式通道与 REST 历史加载应该对该会话产生一致的事件序列与最终结果（遵循项目「流式/历史一致性」约定）。

### 需求 4 — Headless 提示词约束与禁止问用户

**用户故事：** 作为需求方，我想让智能体在干活模式下「只干活、不啰嗦、不问人」，以便结果干净可用、流程不被人机交互阻塞。

#### 验收标准

1. 当处于 headless 模式时，那么系统应该在提示词中追加约束段，明确：当前为执行模式、不允许向用户提问、不允许产出面向用户的对话式回复、干完必须调用 `submit_result`。
2. 当处于 headless 模式时，那么系统应该从工具集中移除 `AskUserQuestion` 等「问用户 / 等用户输入」类工具，以及 `Agent` / `fork` 等「创建子智能体」类工具，使智能体无法调用它们。
3. 当处于 headless 模式且信息不足以完成任务时，那么智能体应该自行决策或通过 `submit_result` 的 `err_msg` 说明无法完成的原因，而不是阻塞等待用户输入。

### 需求 5 — 异常与边界处理

**用户故事：** 作为 SDK 调用方，我想在智能体没能正常交付结果时也得到明确的失败信号，以便程序不会无限等待或拿到含糊结果。

#### 验收标准

1. 当智能体产出纯文本（无 tool call）而未调用 `submit_result` 就要自然结束时，那么系统应该自动追加一条「请调用 submit_result 工具来交付并退出」的提示并再运行一轮（软重试）。
2. 当软重试次数达到上限仍未调用 `submit_result` 时，那么系统应该发出一个标记为失败/未交付的终止事件，并在结果的 `err_msg` 中写明未通过 `submit_result` 交付的诊断信息。
3. 当 agent loop 达到 `max_turns` 上限仍未调用 `submit_result` 时，那么系统应该发出一个标记为失败/未交付的终止事件，包含可诊断的原因。
4. 当 headless 执行过程中发生异常时，那么系统应该发出携带错误信息的终止事件，而不是静默挂起。

### 需求 6 — 两端 SDK helper

**用户故事：** 作为 SDK 调用方，我想用一行代码发起干活请求并拿到最终结果，以便把 Blade Agent 当成一个普通的「智能 API」来集成。

#### 验收标准

1. 当调用方使用 TypeScript SDK（`@blade-hq/agent-kit`）时，那么 SDK 应该提供一个 `run(prompt, schema?)` 形式的 helper，内部完成 session 准备、`chat:send`（headless）、订阅终止事件并返回最终结果。
2. 当调用方使用 Python SDK（`agent-kit-python`）时，那么 SDK 应该提供等价的 `run(prompt, schema?)` helper（内部基于 socket.io 客户端实现）。
3. 当调用方传入 schema 时，那么 helper 的返回值应该是符合该 schema 的结构化数据；不传时返回文本结果。
4. 当 headless 执行失败时，那么 helper 应该以明确的错误（异常/错误返回）告知调用方失败原因，而不是返回空或挂起。

### 需求 7 — 不破坏现有交互式行为与一致性约定

**用户故事：** 作为现有交互式产品的维护者，我想确保干活模式的引入不影响现有会话行为，以便交互式用户体验零回归。

#### 验收标准

1. 当 `headless` 未开启时，那么所有现有的 `chat:send` 行为、事件序列、工具集与提示词应该与改动前完全一致。
2. 当新增 headless 事件路径时，那么应该同时验证流式与历史两个通道（遵循「流式/历史一致性」约定）。
3. 当实现涉及 core/host 文件时，那么单个 Python 文件不应超过 1500 行（遵循 CI 与 pre-commit 强制约束）。

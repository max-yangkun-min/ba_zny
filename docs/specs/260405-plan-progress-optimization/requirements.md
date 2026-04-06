# 需求文档

## 简介

优化 plan 进度更新功能，解决当前因 LLM 上下文不足导致的状态误判问题（如智能体仅提及某 step 就被标记为 done）。引入验收标准（`done_when`）、完整对话历史复用、子智能体共享 tracker、并发控制等改进。

## 背景

当前 `PlanProgressTracker` 每次工具执行后，仅将工具名 + 参数（截断 500 字符）+ 结果（截断 2000 字符）发给 LLM 判断 step 状态变化。由于缺乏对话上下文和验收标准，LLM 频繁误判——尤其是将仅被提及的 step 标记为 done。此外子智能体完全没有接入 plan 进度追踪。

## 需求

### 需求 1 - 引入验收标准字段 `done_when`

**用户故事：** 作为智能体使用者，我希望 plan 的每个 leaf step 都有明确的验收标准，以便进度追踪器能基于客观标准判断完成状态，而非凭猜测。

#### 验收标准

1. PLAN.yaml 的 step 节点支持可选的 `done_when` 字段，类型为 `list[str]`
2. 当规划模式生成 PLAN.yaml 时，LLM 应为每个 leaf step 自动生成 1-3 条 `done_when` 验收标准
3. 每条验收标准应当"可观察、可验证、偏结果"，不应是过程描述（如"已开始实现"）
4. `done_when` 字段对 PLAN.yaml 校验器是可选字段，缺失时不报错
5. 父 step 可以不写 `done_when`，默认由子 step 聚合判断

### 需求 2 - 复用对话历史替代单次工具上下文

**用户故事：** 作为进度追踪系统，我需要看到完整的对话上下文，以便准确判断 step 的完成状态，而不是仅凭单次工具执行的片段信息做推断。

#### 验收标准

1. 当触发 plan 进度更新时，tracker 应接收当前 agent_loop 运行时的 conversation 快照
2. tracker 调用 LLM 时，应将 conversation 快照作为主体上下文，仅替换 system prompt 为 plan tracker 专用 prompt，并在末尾追加判断指令
3. 不再手动拼接工具名/参数/结果，而是由对话历史自然包含这些信息
4. 为控制 token 成本，可设置消息数上限（如最近 30 条），截断时从旧消息开始丢弃

### 需求 3 - 收窄触发范围

**用户故事：** 作为进度追踪系统，我只应在可能推进 plan 进度的工具执行后触发更新，避免无意义的 LLM 调用浪费成本。

#### 验收标准

1. 进度更新仅在以下工具执行完成后触发：`Write`、`Edit`、`RunSkillTool`
2. 移除对 `Agent` 工具的触发（子智能体内部有自己的 tracker 触发）
3. 移除"每 3 次非优先工具触发一次"的逻辑
4. 触发点应在工具结果持久化到对话历史之后，确保 conversation 快照包含最新工具结果

### 需求 4 - 子智能体共享 plan tracker

**用户故事：** 作为使用子智能体完成任务的系统，我希望子智能体的工作进展也能推动 plan 状态更新，而不是只有根智能体的操作才能更新进度。

#### 验收标准

1. 根智能体创建的 `PlanProgressTracker` 实例通过 `ToolCallContext` 传递给子智能体
2. 子智能体的 agent_loop 使用与根智能体相同的 tracker 实例
3. 子智能体触发 plan 更新时，传递的是子智能体自身的 conversation 快照（不包含父智能体的对话）
4. tracker prompt 中应明确告知"这是子智能体的对话"，引导 LLM 只判断与子智能体任务直接相关的 step，不误更新其他 step
5. 并发安全：根/子智能体的 plan 更新不会发生竞争条件

### 需求 5 - 并发控制改为单 worker 队列

**用户故事：** 作为进度追踪系统，我需要确保多个快速连续的工具执行不会导致 plan 更新请求丢失或竞争写入。

#### 验收标准

1. `schedule_update()` 将请求入队 `asyncio.Queue`，不再直接创建 asyncio.Task
2. 后台有且仅有一个 worker 串行消费队列
3. 短时间内堆积的多个请求应合并（burst 合并），只保留最新的 conversation 快照处理
4. `finalize()` 语义为：停止接收新请求 → 等待队列清空 → 做一次 final pass
5. worker 异常不应导致整个 agent_loop 崩溃

### 需求 6 - 状态转换校验与父节点传播

**用户故事：** 作为进度追踪系统，我需要在代码层面防止非法的状态回退，并自动处理父节点状态聚合，而不是完全依赖 LLM 的判断。

#### 验收标准

1. 禁止 `done → running`、`done → pending` 等非法状态回退，代码层直接拦截
2. 当一个 step 的所有子 step 都为 done 时，代码层自动将父 step 标记为 done（不依赖 LLM）
3. 如果 LLM 返回了非法状态转换，应忽略该条更新并记录 warning 日志

### 需求 7 - 附加修复

**用户故事：** 作为开发者，我希望修复当前实现中已知的一致性和可调试性问题。

#### 验收标准

1. `Edit PLAN.yaml` 操作也应触发 `assign_step_ids()` 校验，与 `Write PLAN.yaml` 一致
2. plan_status 历史记录应额外存储 `trigger_tool`（触发工具名）和 `loop_name`（根/子智能体标识），便于 debug
3. finalize 也使用完整对话历史 + done_when 标准判断，逻辑与增量更新一致

# 需求文档

## 简介

当多个子智能体（fork agent）并行执行时，它们的事件按各自完成速度交错到达 TUI，类似 `docker compose up` 多个服务的日志输出——不同来源的行随机穿插在一起。当前所有输出使用统一样式，用户无法在交错流中快速识别某行属于哪个 agent。

本需求通过为不同 agent 分配不同颜色，让用户在交错输出中一眼识别事件来源。

## 需求

### 需求 1 - 子 agent 颜色分配

**用户故事：** 作为 TUI 用户，我想要不同子 agent 的输出用不同颜色显示，以便在交错输出流中快速识别每行事件的来源。

#### 验收标准

1. root agent（loop_name="agent"）保持默认颜色，不受影响
2. 当一个新的子 agent 首次出现时，系统应该从预定义色板中按顺序为其分配一个颜色
3. 预定义色板应包含 6-8 个在终端暗色背景下高对比度的颜色
4. 当子 agent 数量超过色板大小时，系统应该循环复用颜色
5. 同一个 loop_name 在整个 session 生命周期内应始终映射到同一个颜色

### 需求 2 - Turn 分隔线着色

**用户故事：** 作为 TUI 用户，我想要 turn 分隔线带有对应 agent 的颜色，以便在交错输出中快速定位某个 agent 的新 turn 开始。

#### 验收标准

1. 当显示子 agent 的 turn 分隔线时，系统应该使用该 agent 的分配颜色渲染整行文本
2. 当显示 root agent 的 turn 分隔线时，系统应该保持默认的 `$text-muted` 颜色

### 需求 3 - ToolCallBlock 标题着色

**用户故事：** 作为 TUI 用户，我想要工具调用标题带有来源 agent 的颜色标记，以便在多个 agent 的工具调用交替出现时识别归属。

#### 验收标准

1. 当子 agent 发起工具调用时，ToolCallBlock 的标题行（`▶ ToolName  args`）应该使用该 agent 的分配颜色
2. root agent 的 ToolCallBlock 保持默认样式

### 需求 4 - AssistantMessage 着色

**用户故事：** 作为 TUI 用户，我想要子 agent 的 LLM 文本输出也带有颜色区分，以便在不同 agent 的文本交替出现时保持连贯的视觉归属。

#### 验收标准

1. 当子 agent 产生 LLM 文本输出时，AssistantMessage 的文本应该使用该 agent 的分配颜色
2. root agent 的 AssistantMessage 保持默认样式

### 需求 5 - 子 agent 结束标记

**用户故事：** 作为 TUI 用户，我想要在子 agent 完成时看到一条彩色结束分隔线，以便在交错输出流中明确知道某个 agent 已结束、不会再有后续输出。

#### 验收标准

1. 当子 agent 的执行完成时，系统应该显示一条格式为 `--- {loop_name} 完成 ---` 的分隔线
2. 该结束分隔线应该使用与该 agent 相同的分配颜色
3. 结束分隔线应该出现在该 agent 最后一条输出之后

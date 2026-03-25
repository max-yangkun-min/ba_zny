# 技术设计文档：消息展示体系重构

## 简介

本设计对应 `260325-message-display-redesign` 的最新版 PRD，目标是把 Web 端对话区、状态条、左右侧栏和多智能体消息流统一为 V4 原型的展示语言，并补齐为实现所需的后端数据接口与前端兼容策略。

输入来源：

- 需求文档：`docs/specs/260325-message-display-redesign/requirements.md`
- Pencil 原型：`pencil-new.pen`
- 本轮实现补充：子智能体内部上下文隐藏、技能状态条改为真实数据源

## 架构概览

```mermaid
flowchart TD
  AppShell["AppShell"] --> GlobalHeader["GlobalHeader"]
  AppShell --> LeftPanel["LeftPanel"]
  AppShell --> CenterPanel["CenterPanel / ChatView"]
  AppShell --> RightPanel["RightPanel"]

  CenterPanel --> MessageList["MessageList"]
  MessageList --> AssistantTurn["AssistantTurnBlock"]
  AssistantTurn --> ToolCall["ToolCallBlock"]
  AssistantTurn --> AgentLoop["AgentLoopBlock"]

  ChatView --> SkillStatusBar["SkillStatusBar"]

  Server["FastAPI / Socket.IO"] --> SessionRoute["/api/sessions/*"]
  Server --> SkillRoute["/api/skills/*"]

  SessionRoute --> ConversationLog["ConversationLog.build_ui_context()"]
  SessionRoute --> SkillStats["session skill stats"]
```

## 设计目标

### 1. 统一消息视觉语言

- 助手正文不再使用气泡
- 工具调用、子智能体、子智能体内部工具统一使用左色条和缩进表达层级
- 折叠态与展开态不切换视觉范式，不再出现“折叠是卡片，展开是色条”的跳变

### 2. 折叠逻辑从“单消息”升级为“轮次”

- `MessageList` 不直接逐条渲染 assistant message，而是按 turn 聚合成 `assistant_turn`
- 每个 turn 内部再决定摘要行、锚点文本、展开后的完整消息序列
- 子智能体不走锚点算法，采用独立的一行摘要规则

### 3. 隐藏运行时内部上下文

- 子智能体 fork 时注入的父级摘要上下文属于系统内部消息，不应该暴露给用户
- 新数据统一包裹 `<system-reminder>...</system-reminder>`
- 前端对旧数据做兼容隐藏，避免历史会话继续展示旧版“# 上下文”块

## 前端设计

### 1. 顶层布局

`AppShell` 负责三栏布局：

- 顶部：`GlobalHeader`
- 左栏：会话列表、文件树、检查点、后端地址设置
- 中栏：`ChatView`
- 右栏：`RightPanel`

`RightPanel` 收敛为两个标签：

- `态势 + 规划`
- `预览`

### 2. 消息数据建模

消息渲染前先整理为以下 block：

1. `message`
2. `assistant_turn`
3. `planning_phase`
4. `planning_divider`

其中 `assistant_turn` 是主要计算单元，包含：

- 该轮全部 assistant message
- 轮次内 reasoning
- 轮次内全部 tool calls
- 锚点前摘要消息
- 锚点后可见消息

### 3. 主对话轮次折叠算法

实现位置：

- `web/packages/core/src/components/chat/display-utils.ts`
- `web/packages/core/src/components/chat/AssistantTurnBlock.tsx`

规则：

1. 从后向前寻找第一条有非空自然语言文本的消息作为锚点
2. 锚点前的消息只参与摘要行聚合
3. 锚点及之后的消息完整显示
4. 若轮次内无文本，则最后一条消息作为 fallback 锚点

补充交互：

- 折叠态时，工具摘要行放在轮次顶部
- 展开态时，“收起本轮详情”也放在轮次顶部，避免入口掉到底部

### 4. 工具调用摘要行

实现位置：

- `display-utils.ts`
- `ToolCallBlock.tsx`

规则：

- 只统计成功工具调用
- `Write` / `Edit` / 有输出文件的 `RunSkillTool` 优先转成文件标签
- 其余工具按名称聚合为 `名称 ×次数`
- `FinishTask` 参与总数，但不生成普通聚合标签

### 5. 子智能体折叠规则

实现位置：

- `AgentLoopBlock.tsx`

规则：

- 完成态默认折叠成一行
- 运行中自动展开
- 一行摘要依赖三类信息：
  - 父级 `Agent` 工具传入的 `description`
  - 子智能体内部工具聚合摘要
  - `FinishTask.title`

### 6. 内部消息隐藏

实现位置：

- `web/packages/core/src/lib/chat.ts`
- `web/packages/core/src/stores/session-store.ts`
- `web/packages/core/src/components/chat/MessageList.tsx`

前端定义 `isHiddenInternalMessage()`，统一隐藏两类消息：

1. 完整包在 `<system-reminder>` 中的内部消息
2. 旧版 fork 注入消息：
   - 包含“父智能体在派生你之前已经完成了一些操作。”
   - 包含 “`read_file`”
   - 包含 “# 你的任务”

这样新老数据都不会再显示内部上下文块。

### 7. 状态条数据来源

实现位置：

- `SkillStatusBar.tsx`
- `use-skill-stats.ts`
- `api/skills.ts`

状态条拆为三项：

- 后台任务数
- 已加载技能数
- 技能商店总数

其中：

- 已加载技能数 = `workspace/<session_id>/.agent/skills` 的直接子目录数
- 技能商店总数 = 远端 registry `/health` 返回的 `skill_count`

前端不再通过 `/api/skills` 列表硬推导数量。

## 后端设计

### 1. 会话历史构建

实现位置：

- `core/src/blade_agent/core/session.py`
- `server/src/blade_agent/server/routes/sessions.py`

修复点：

- 根会话的 `ConversationLog` 可以枚举 `subagents`
- 子智能体 `ConversationLog` 不允许继续回扫根目录 `subagents`

这样可以避免 `/api/sessions/{id}/messages` 在构建 UI 上下文时无限递归。

### 2. 子智能体上下文包装

实现位置：

- `core/src/blade_agent/core/executor/fork.py`

fork 时给子智能体注入的父级总结消息改为：

```text
<system-reminder>
...
</system-reminder>
```

这样前端可以统一识别并隐藏。

### 3. 会话级技能统计接口

实现位置：

- `core/src/blade_agent/core/engine.py`
- `server/src/blade_agent/server/routes/sessions.py`

新增接口：

- `GET /api/sessions/{session_id}/skill-stats`

返回：

- `loaded_skill_count`
- `remote_connected`
- `remote_skill_count`

## 兼容策略

### 1. 历史数据兼容

旧会话里已经落盘的 fork 上下文没有 `system-reminder` 包裹，因此前端增加 legacy 文案匹配隐藏。

### 2. 流式与历史一致性

同一条内部消息在历史加载和实时渲染都不应被用户看到，因此过滤逻辑放在：

- 历史路径：`session-store`
- 渲染兜底：`MessageList`

## 测试策略

### 自动化检查

Python：

1. `uv run pytest tests/test_fork.py tests/test_planning_mode.py`

前端：

1. `pnpm --dir web typecheck`
2. `pnpm --dir web exec biome check ...`

### 浏览器验证

使用 `agent-browser` 验证至少以下场景：

1. 历史会话中不再出现“上下文”内部块
2. 子智能体完成态默认折叠为一行
3. 本轮详情开关位于轮次顶部
4. 状态条显示真实的已加载技能数和技能商店总数

## 风险与取舍

### 1. 旧数据无法回填标签

旧历史数据不会被补写成 `system-reminder`，只能靠前端兼容隐藏。这样不会改写用户历史，但会保留一层文案特征匹配逻辑。

### 2. 技能状态条使用轮询刷新

为了让会话中动态下载的技能在 UI 上尽快反映，前端对 skill stats 做定时刷新。这比引入新的实时事件更简单，但会产生少量额外请求。

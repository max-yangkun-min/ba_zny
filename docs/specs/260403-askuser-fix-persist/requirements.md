# 需求文档

## 简介

修复 AskUserQuestion 组件的两个核心问题：首次点击"确认"无反馈导致用户重复点击、历史加载时已回答问题仍显示按钮。实现每个 AskUserQuestion 独立的回答状态判定，确保前端 UI 状态与后端对话历史一致。

## 需求

### 需求 1 - 点击确认后立即禁用并显示 loading 状态

**用户故事：** 作为用户，我想要在点击"确认"后立即看到按钮变为 loading/disabled 状态，以便我知道操作已生效，不会重复点击。

#### 验收标准

1. 当用户点击"确认"按钮时，按钮应立即变为 disabled 状态并显示 loading 指示器
2. 当按钮处于 loading 状态时，不允许再次点击触发二次请求
3. 如果提交失败（如 `system:error` 事件），按钮应恢复为可点击状态

### 需求 2 - 历史加载时已回答的 AskUserQuestion 回显用户选择

**用户故事：** 作为用户，我想要在刷新页面或切换 session 后，历史中已回答的 AskUserQuestion 正确回显我当时选择的选项（高亮显示），且不显示确认按钮，以便对话历史的展示与实际状态一致。

#### 验收标准

1. 当页面加载历史消息时，已回答的 AskUserQuestion 块应隐藏确认按钮
2. 当页面加载历史消息时，已回答的 AskUserQuestion 块应高亮显示用户当时选择的选项
3. 当页面加载历史消息时，未回答的 AskUserQuestion 块（session 处于 waiting_for_input 状态）应显示可点击按钮
4. 判定"已回答"的逻辑：该 AskUserQuestion 工具调用之后的消息序列中存在用户回答消息
5. 用户选项的回显来源：解析用户回答消息中的 `- 问题 -> 选项` 格式，匹配回原始选项并高亮

### 需求 3 - 多个 AskUserQuestion 独立状态

**用户故事：** 作为用户，我想要在同一 session 中有多个 AskUserQuestion 时，每个问题的回答状态独立判定，以便只有最新的未回答问题显示按钮。

#### 验收标准

1. 当 session 处于 waiting_for_input 状态时，只有最后一个未回答的 AskUserQuestion 显示按钮
2. 当 session 处于 waiting_for_input 状态时，所有历史中已回答的 AskUserQuestion 应显示为 disabled
3. 当 session 处于 completed/running 等非 waiting_for_input 状态时，所有 AskUserQuestion 均显示为 disabled

# 技术设计

## 架构概览

本次改动分为后端注入与前端渲染两部分：

```mermaid
graph TD
    A[用户消息] --> B[Engine.chat]
    B --> C{是否触发自动搜索}
    C -- 否 --> D[原消息进入对话]
    C -- 是 --> E[SkillRegistry.search]
    E --> F[构造 system-reminder]
    F --> G[追加到当前 user message 尾部]
    G --> H[ConversationLog 持久化]
    H --> I[agent_loop / 历史加载]
    I --> J[MarkdownContent]
    J --> K[Streamdown components 隐藏 system-reminder]
```

## 技术方案

### 1. 后端自动搜索注入

在 `core/src/blade_agent/core/engine.py` 中新增三类辅助逻辑：

1. 文本提取：从 `str | list[content-part]` 消息中抽取可用于搜索的文本
2. 触发判断：基于启发式规则判定是否自动搜索
3. reminder 构造：将查询与 Skill Registry 搜索结果格式化为 `<system-reminder>` 块

#### 注入位置

放在 `Engine.chat()` 中、用户消息持久化之前。这样：

- LLM 实际看到的是追加了 reminder 的消息
- ConversationLog 历史里也持久化同样内容，保证历史加载与实时路径一致
- 前端通过统一渲染规则隐藏 reminder，不会泄露到 UI

#### reminder 文案

统一格式：

```xml
<system-reminder>
以下是系统针对当前用户请求预先检索到的 Skill Registry 结果。
查询：{query}
结果：
1. {skill_name}: {description}
2. ...
如果这些结果相关，请优先继续探索 skill registry，而不是立刻反问用户。
如果结果不相关，可忽略此提醒。
</system-reminder>
```

### 2. 触发规则

采用轻量启发式，优先减少误触发：

- 跳过空文本、图片-only、斜杠命令
- 跳过简单寒暄/确认/短回复
- 跳过短文本
- 命中任务关键词或问题关键词时触发
- 未命中关键词但文本较长时触发

这样无需额外模型调用，规则可直接单元测试。

### 3. 每个 session 最多触发一次

通过扫描整个 `ConversationLog` 中是否已经存在自动搜索 reminder 标记实现：

- 若会话日志中已存在自动搜索 reminder，则本次直接跳过自动搜索
- 若会话日志中不存在，则允许当前消息按触发规则执行一次自动搜索

该策略基于完整会话日志判断，因此在服务重启、历史重载或 rewind 后依然成立。

### 3.1 XML 安全性

构造 reminder 时，所有来自用户输入和搜索结果的动态文本都必须先做 XML 转义，再写入 `<system-reminder>` 块，防止用户输入 `</system-reminder>` 等片段提前闭合标签并导致内部提示泄露到前端。

### 4. 前端隐藏策略

新增统一包装组件 `MarkdownContent`，内部基于 Streamdown 的 `allowedTags` 和 `components` 配置隐藏 `system-reminder`：

- `allowedTags={{ "system-reminder": [] }}`
- `components={{ "system-reminder": () => null }}`

所有原本直接使用 `Streamdown` 的聊天/规划/预览渲染入口改用该包装组件。

### 5. 流式与历史一致性

因为 reminder 会在后端持久化进消息内容：

- 实时运行时，用户当前轮次仍先看到 optimistic 原文，不暴露 reminder
- 历史重载时，会读取到包含 reminder 的文本，但渲染层会统一隐藏
- 因此最终可见内容保持一致

## 测试策略

1. Python 单元测试
   - 简单问句跳过
   - 短文本跳过
   - 任务型问题触发
   - session 内仅触发一次
   - reminder 动态内容会被 XML 转义
   - reminder 生成格式正确
   - 消息内容追加逻辑正确

2. 前端类型检查
   - `pnpm typecheck`

3. 手工验证
   - “你好”不触发搜索
   - “帮我实现一个 React 登录页”触发搜索
   - 包含 reminder 的消息在 UI 中不显示 reminder 内容

## 风险与取舍

- 当前先采用 Streamdown `components` 隐藏，是最小改动方案
- 该方案只处理渲染层；若后续发现 reminder 会影响摘要提取、复制文本、搜索索引等前置文本逻辑，再补字符串级 strip 方案

# 技术设计

## 架构概览

新增一个独立的 extension（`ask-user-question.ts`），通过 `pi.registerTool()` 注册 `askUserQuestion` 工具。工具在 `execute()` 中直接调用 `ctx.ui.select()` / `ctx.ui.input()` 阻塞等待用户交互，收集回答后格式化为 markdown 引用文本返回。

```
LLM 调用 askUserQuestion
  → execute() 接收 ctx
    → 遍历 questions[]
      → ctx.ui.select(question, [...options, "其他"])  // 阻塞等待用户选择
      → 如果选了"其他" → ctx.ui.input(question)      // 阻塞等待用户输入
    → 格式化所有 Q&A 为 markdown 引用文本
  → 返回 AgentToolResult（tool result）
```

## 新增文件

- `pi-prototype/src/ask-user-question.ts` — 工具定义与实现

## 修改文件

- `pi-prototype/src/index.ts` — 注册 extension
- `pi-prototype/src/plan-mode.ts` — PLANNING_TOOL_NAMES 添加 askUserQuestion

## 实现细节

### 1. 工具参数 Schema（TypeBox）

与 Issue #119 中 Claude Code 的 Schema 保持一致：

```typescript
const askUserQuestionParameters = Type.Object({
  questions: Type.Array(
    Type.Object({
      question: Type.String({ description: "完整问题，应清晰并以 '?' 结尾" }),
      header: Type.String({ description: "简短标签（最多 12 字符）" }),
      multiSelect: Type.Boolean({ description: "是否允许多选" }),
      options: Type.Array(
        Type.Object({
          label: Type.String({ description: "显示文本（1-5 个词）" }),
          description: Type.String({ description: "选项含义说明" }),
        }),
        { minItems: 2, maxItems: 4 }
      ),
    }),
    { minItems: 1, maxItems: 4 }
  ),
})
```

### 2. 单选实现

使用 **索引映射** 避免 label 碰撞和截断问题。`ctx.ui.select()` 返回的是用户选择的显示文本，通过索引反查原始 option：

```typescript
const displayOptions = options.map((o, i) => `${i + 1}. ${o.label} — ${o.description}`)
displayOptions.push("其他（自由输入）")
const selected = await ctx.ui.select(question, displayOptions)
// 通过 startsWith(`${i + 1}. `) 反查索引
```

- 用户选择常规选项 → 返回对应的 `label`
- 用户选择"其他" → 调用 `ctx.ui.input(question)` 获取自由输入
- 用户取消（ESC / undefined） → 使用"（未回答）"占位

### 3. 多选实现

`ctx.ui.select()` 不支持原生多选。采用循环选择方案：

1. 显示所有选项 + "其他（自由输入）" + "✓ 完成选择"
2. 用户选中一个 → 标记为已选（加 `[✓]` 前缀），加入已选列表
3. 重复直到用户选择"✓ 完成选择"或所有选项都已选
4. 如果选了"其他"→ 调用 `ctx.ui.input()` 获取自由输入，加入已选列表，**然后继续选择流程**（不 break）
5. 多选结果用**换行**分隔返回（与需求一致）

### 4. 回答格式化

```
> {question}
{answer}
```

多个问题用空行分隔：

```
> Which auth method do you prefer?
OAuth 2.0

> Which libraries should we use?
React Query
Zustand
```

### 5. Extension 注册

在 `index.ts` 中作为独立 extension 注册到 root session：

```typescript
import { createAskUserQuestionExtension } from "./ask-user-question.js"

// 在 createRootSession 的 extensions 中添加
extensions: [
  createPlanModeExtension({ workspace: manager.sessionDir }),
  createAskUserQuestionExtension(),
  createRuntimeCommandsExtension(manager),
  createInteractPrefixExtension(manager),
],
```

### 6. 工具可用性

- 该工具在 planning 和 executing 阶段都可调用。在 plan-mode.ts 的 `PLANNING_TOOL_NAMES` 中添加 `"askUserQuestion"`
- **当前 scope 仅支持 root agent**。子 agent 的 extensions 为空数组，不包含此工具。子 agent 向用户提问的支持留作后续迭代

## 已知限制

- 子 agent 无法使用此工具（extensions 未传递给子 agent）
- RPC/Web 端的交互语义与 TUI 不同，降级处理留作 #132
- `header` 字段保留在 schema 中但当前未用于格式化（保持与 Claude Code schema 一致）

## 测试策略

- 手动测试：在 TUI 交互模式下，通过 system prompt 指示模型使用 askUserQuestion 工具
- 验证单选、多选、自由输入、取消等场景
- 验证回答格式符合 markdown 引用规范

## 安全考虑

- 工具仅在 TUI 交互模式下有 UI（`ctx.hasUI`），非交互模式降级处理留作 #132
- 用户输入为纯文本，无注入风险

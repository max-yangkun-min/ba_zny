# 技术设计

## 架构概览

修改范围集中在 `pi-prototype/src/plan-mode.ts` 单文件。核心变更：将 `confirm_plan` 从"模型驱动的二次调用协议"改为"工具内直接使用 `ctx.ui.select` 的单次调用"。

`ToolDefinition.execute` 的第五个参数就是 `ExtensionContext`，无需通过闭包捕获。

## 需要修改的文件

- `pi-prototype/src/plan-mode.ts` — 唯一需要修改的文件

## 详细设计

### 1. 重构 confirm_plan 工具

**删除：**
- `CONFIRM_PLAN_PARAMETERS` 中的 `confirmed` 字段 → 改为 `Type.Object({})`
- `ConfirmPlanInput` 类型
- `planPreviewed` / `previewedThisTurn` 状态变量及所有相关逻辑
- `ConfirmPlanDetails` 中的 `pending_confirmation` 字段

**修改 execute 签名：**

```typescript
async execute(
  _toolCallId: string,
  _params: Record<string, never>,
  signal: AbortSignal | undefined,
  _onUpdate: AgentToolUpdateCallback<ConfirmPlanDetails> | undefined,
  ctx: ExtensionContext,
): Promise<AgentToolResult<ConfirmPlanDetails>>
```

**新 execute 逻辑：**

```
1. refreshTracker() 加载 plan.yaml
2. 校验 plan 非空（复用现有逻辑）
3. 格式化计划文本（复用 formatPlanNumbered）
4. 如果 ctx.hasUI：
   a. 通过 pi.sendMessage 展示格式化计划（display: true, triggerTurn: false）
   b. 调用 ctx.ui.select("确认计划", ["确认并进入执行阶段", "输入修改意见"], { signal })
   b'. select 返回后检查 signal?.aborted → 若已中止，throw DOMException("confirm_plan aborted", "AbortError")
   c. 如果选择"确认" → 切换到 executing 阶段（复用现有切换逻辑），updateUi(ctx)
      - 返回简短结果，不重复回显计划
   d. 如果选择"修改" → ctx.ui.input("请输入修改意见", undefined, { signal })
      - input 返回后检查 signal?.aborted → 若已中止，throw DOMException
      - 非空文本 → 返回用户反馈给模型，保持 planning
      - undefined/空白 → 返回"修改已取消"，保持 planning
   e. 如果 select 返回其他值（用户取消）→ 返回取消信息，保持 planning
5. 如果 !ctx.hasUI（降级，仅 print/json 模式）：
   a. 返回格式化计划文本
   b. 明确返回当前模式无法完成交互式确认
```

**关键约束：**
- `pi.sendMessage` 仅用于展示计划正文；工具返回值不再重复整段计划，避免 UI/历史双重渲染
- 对话框必须绑定 `signal`，避免中断后遗留悬挂弹框
- 确认或取消后都要落到确定状态：`executing` 或 `planning`，不留隐式"待输入"状态

### 2. 更新 system-reminder

`before_agent_start` 中规划阶段的 system-reminder 简化为：

```
你当前处于规划阶段。
只允许使用只读工具，以及 search_skills、get_skill_content。
先分析任务与技能，再使用 write_plan 工具写入计划。
规划阶段的最终目标是调用 confirm_plan 退出规划模式、进入执行阶段。
调用 confirm_plan 会展示计划并让用户选择确认或修改。
如果用户要求修改，根据反馈使用 write_plan 修改后重新调用 confirm_plan。
```

### 3. 清理 turn_end 钩子

移除 `previewedThisTurn = false`，保留 `updateUi(ctx)` 调用。

## Mermaid 流程图

```mermaid
sequenceDiagram
    participant M as 模型
    participant T as confirm_plan 工具
    participant UI as Extension UI (TUI/RPC)
    participant U as 用户

    M->>T: confirm_plan()
    T->>T: 加载 plan.yaml, 格式化计划
    T->>UI: sendMessage(格式化计划)
    UI->>U: 展示计划文本
    T->>UI: select("确认计划", ["确认", "修改"], { signal })
    UI->>U: 展示选择器
    alt 用户选择"确认"
        U->>UI: 选择"确认"
        UI->>T: "确认并进入执行阶段"
        T->>T: phase = "executing", 切换工具集, updateUi
        T->>M: "已切换到执行阶段"
    else 用户选择"修改"
        U->>UI: 选择"修改"
        UI->>T: "输入修改意见"
        T->>UI: input("请输入修改意见", { signal })
        UI->>U: 展示文本输入框
        U->>UI: 输入修改意见
        UI->>T: 用户修改意见文本
        T->>M: "用户要求修改：{修改意见}"
    else 用户取消（非 abort）
        U->>UI: 取消选择
        UI->>T: undefined
        T->>M: "用户取消确认，保持规划阶段"
    else signal 中断
        U->>UI: Esc / abort
        UI->>T: undefined (signal.aborted = true)
        T->>T: throw DOMException("AbortError")
    end
```

## 测试策略

- 构建验证：`pnpm build` 通过
- 手动测试：TUI 中运行完整的规划→确认→执行流程

## 安全考虑

无安全影响，变更仅涉及 UI 交互流程。

## 兼容性风险

- `!ctx.hasUI` 不等于"非 TUI"，RPC 模式也有 UI；分支判断按 `hasUI` 而非按模式二分
- 若不把 `signal` 传给 `select` / `input`，中断后可能遗留悬挂对话框。实际实现中除了传递 signal 外，还在每次 UI 调用返回后显式检查 `signal?.aborted` 并抛出 `DOMException`，确保中止信号被正确传播
- 若 `pi.sendMessage` 与工具返回值都回显完整计划，流式 UI 与历史回放会出现重复展示

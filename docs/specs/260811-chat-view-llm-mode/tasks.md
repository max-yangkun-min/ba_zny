# 实施计划

- [x] 0. 先录兼容基线（动手前完成）
  - `chat-view-compat.test.tsx`：正常会话 / 登录引导 / classNames+slots 三个 DOM 快照
  - 在任何重构之前提交，作为"改动前"的证据
  - _需求 2_

- [x] 1. 抽出共用展示层
  - 把 `ChatView` 现有的那段 JSX 抽成内部 `ChatSurface`（消息列表 + 输入框 + 状态条 + 出错条）
  - 智能体那条路改为经 `ChatSurface` 渲染，行为不变
  - 跑现有 `chat-view.test.tsx` 8 个用例，不改用例即通过
  - _需求 2_

- [x] 2. `useLlmChat`：标准 OpenAI 流式对话
  - `POST {baseURL}/chat/completions`，`stream: true`
  - 按 `\n\n` 缓冲解析 SSE，处理 `data: [DONE]`，累积 `delta.content`
  - 按 `index` 累积 `delta.tool_calls`，维护 OpenAI 形状的内部 `messages`
  - 错误映射：HTTP 非 2xx、流内 `error`、网络中断、主动停止
  - _需求 1、需求 4_

- [x] 3. 工具多轮循环
  - `finish_reason === "tool_calls"` 时调 `onToolCall`，结果作为 `{role:"tool"}` 回喂并再请求
  - `maxToolRounds` 上限；工具名不匹配或执行抛错时把错误回喂给模型
  - 映射成 `ChatMessage.tool_calls`，复用现有工具卡片
  - _需求 4_

- [x] 4. `LlmChat` 组件与 `LlmChatHandle`
  - 组件不调用 `useBladeClient`（这类应用可能没有 `BladeProvider`）
  - `onLlmReady` 交出 `insertText` / `send` / `reset`，引用保持稳定
  - _需求 1、需求 3_

- [x] 5. `ChatView` 上层分流
  - `mode?: "agent" | "llm"`，默认 `agent`；导出 `AgentChat` / `LlmChat`
  - 现有 props 语义一律不变
  - _需求 2_

- [x] 6. 单元测试
  - 按设计里「测试策略」逐条补齐，含跨分片 SSE、工具循环、轮数上限、三类错误、停止、历史截断
  - _需求 1、2、4_

- [x] 7. 文档与公共面
  - `pnpm api:update` 重新生成 `public-api.md`
  - README 新增「纯 LLM 模式」一节（含透传代理形态与协议说明），`pnpm api:check` 通过
  - _需求 1、需求 3_

- [ ] 8. 改造 `intelligent-app` 模式3 示例
  - 前端换成 `<ChatView mode="llm">`，删掉手写的聊天面板，只留设置/登录那一小块
  - 后端从自定义 SSE 契约改成 OpenAI 透传代理（补密钥转发）
  - 工具声明与执行挪到前端 `onToolCall`，调应用自己的 `/api/orders`
  - _需求 1、需求 3、需求 4_

- [x] 9. 兼容性收尾核对
  - 三个快照不改即通过；现有单测一行未动
  - `public-api.md` diff 只有新增行；改动文件清单不含 `use-agent-session.ts` / `agent-client/` / 服务端
  - `blade-chat-element.tsx`、两份样式入口、peer 依赖均未变
  - _需求 2_

- [x] 10. 浏览器端到端验证
  - Chrome CDP + 真网关走通：业务区点单 → 句柄塞进输入框 → 提问 → 工具卡片出现 →
    回答用上应用自己的订单数据（20600+7900=28500）
  - 第 8 步（示例改造）单独做：它会大幅改写 `intelligent-app` 的模式3，与仍未合并的
    #1652 冲突，等那条合完再上
  - _需求 1、需求 4_

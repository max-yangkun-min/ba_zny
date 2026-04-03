# 实施计划

- [x] 1. 后端：新增 AskUserAnswerEntry 并接入存储链路
  - entries.py: 新增 ASK_USER_ANSWER EntryKind + AskUserAnswerEntry 类
  - entries.py: 加入 Entry Union、UI_VISIBLE_KINDS
  - session.py: build_ui_context() 处理 ASK_USER_ANSWER kind
  - engine.py: chat() 接收 askuser_answer 参数，存 AskUserAnswerEntry
  - socketio_handlers.py: chat:send 提取并透传 askuser_answer

- [x] 2. 前端：AskUserQuestionBlock submitted 状态 + loading UI + 失败恢复
  - 新增 submitted 本地状态，点击后 disabled + loading spinner
  - sessionStatus 失败/中断时重置 submitted
  - onAnswer 签名变更：增加 toolCallId + answerData 参数

- [x] 3. 前端：回调链路透传 toolCallId + answerData
  - ToolCallBlock, AssistantTurnBlock, MessageList, ChatView: onAnswer 签名更新
  - socket.ts send(): 支持 askuserAnswer 参数
  - PlanVisualization, RightPanel, SkillCreatorPanel, CenterPanel, LeftPanel: 适配新签名

- [x] 4. 前端：历史加载时从 ask_user_answer entries 回显选项
  - chat-store: 新增 askAnswers 字段和 setAskAnswers action
  - session-store: 历史加载时提取 ask_user_answer entries 构建 answersMap
  - MessageList → AssistantTurnBlock → ToolCallBlock: 透传 askAnswers/answerData

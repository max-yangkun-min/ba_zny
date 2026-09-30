// 公开面：npm 接入方可以依赖的全部名字。第一方（内置 Web、浏览器插件）用的聊天内部块
// 从 `@blade-hq/agent-react/internal` 取，富输入从 `@blade-hq/agent-react/rich-input` 取。
// agent-client 不再从这里转出：接入方直接从 `@blade-hq/agent-client` import。

// ============================== React 绑定 ==============================
export { BladeProvider, useBladeClient } from "./context"
export type { BladeProviderProps } from "./context"
export type { BladeHost, HostAttachment, HostCatalogItem } from "./host"
export { useAgentSession } from "./hooks/use-agent-session"
export type { UseAgentSessionOptions, UseAgentSessionResult } from "./hooks/use-agent-session"
// 会话回放：内置技能 connect-blade-agent-frontend 教接入方用这几个，保持公开
export { useReplay } from "./hooks/use-replay"
export type { ReplayMismatch, UseReplayResult } from "./hooks/use-replay"
export { ReplayBar } from "./components/ReplayBar"
export type { ReplayBarProps } from "./components/ReplayBar"
export { ReplayMismatchPrompt } from "./components/ReplayMismatchPrompt"
export type { ReplayMismatchPromptProps } from "./components/ReplayMismatchPrompt"

// ============================== 聊天界面 ==============================
export { ChatView } from "./components/ChatView"
export type { ChatViewProps } from "./components/ChatView"
export type {
  AskUserQuestionRendererProps,
  AssistantTextRendererProps,
  ChatViewClassNames,
  ChatViewRenderers,
  ChatViewSlots,
  PlanUpdateRendererProps,
  ToolCallRenderer,
  ToolRendererProps,
  UserMessageRendererProps,
} from "./chat/customization"
export type { FollowupInteractionEvent } from "./chat/followup-interaction"
export type { AskUserQuestionData } from "./chat/AskUserQuestionBlock"
export type { PlanStepStatus, PlanUpdateData } from "./components/PlanUpdateBlock"
export type { LlmChatHandle } from "./components/LlmChat"
export type { ChatCompletionTool, LlmChatOptions, LlmToolCall } from "./hooks/use-llm-chat"

// ============================== Markdown ==============================
export { MarkdownContent } from "./chat/markdown/MarkdownContent"
export type { MarkdownContentProps } from "./chat/markdown/MarkdownContent"

export { TopicAssetSubmitDialog, useTopicAssetSubmissionAccess } from "./components/TopicAssetSubmitDialog"
export type { TopicAssetSubmitDialogProps } from "./components/TopicAssetSubmitDialog"

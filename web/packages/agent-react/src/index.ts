// ============================== React 绑定 ==============================
export { BladeProvider, useBladeClient } from "./context"
export type { BladeProviderProps } from "./context"
export { useAgentSession } from "./hooks/use-agent-session"
export type { UseAgentSessionOptions, UseAgentSessionResult } from "./hooks/use-agent-session"
export { useReplay } from "./hooks/use-replay"
export type { ReplayMismatch, UseReplayResult } from "./hooks/use-replay"
export { useLlmChat } from "./hooks/use-llm-chat"
export type {
  ChatCompletionTool,
  LlmChatOptions,
  LlmToolCall,
  UseLlmChatResult,
} from "./hooks/use-llm-chat"

// ============================== 聊天界面 ==============================
export { ChatView } from "./components/ChatView"
export type {
  ChatViewClassNames,
  ChatViewProps,
  ChatViewRenderers,
  ChatViewSlots,
  FollowupInteractionEvent,
} from "./components/ChatView"
// 下层组件：已经确定要哪种模式的可以直接用，不必经 ChatView 分流
export { AgentChat } from "./components/AgentChat"
export type { AgentChatProps } from "./components/AgentChat"
export { LlmChat } from "./components/LlmChat"
export type { LlmChatHandle, LlmChatProps } from "./components/LlmChat"
export type { LlmAdvancedSettings, LlmOverride } from "./components/LlmAdvancedSettings"
export { MarkdownContent } from "./components/MarkdownContent"
export type { MarkdownContentProps } from "./components/MarkdownContent"
export {
  formatExecutionDuration,
  getExecutionDurationMs,
  getExecutionSummaryLabel,
  getExecutionToolIntent,
  getExecutionToolTypeLabel,
  resolveTurnDisplayMode,
} from "./components/AssistantTurnBlock"
export { ReplayBar } from "./components/ReplayBar"
export type { ReplayBarProps } from "./components/ReplayBar"
export { ReplayMismatchPrompt } from "./components/ReplayMismatchPrompt"
export type { ReplayMismatchPromptProps } from "./components/ReplayMismatchPrompt"
export type { ToolCallRenderer } from "./components/ToolCallBlock"
export { ContextCard } from "./components/ContextCard"
export type { ContextCardProps } from "./components/ContextCard"

// ============================== 客户端全量转出 ==============================
// 方便接入方只装一个包：agent-client 的全部公共面从这里原样可用。
export * from "@blade-hq/agent-client"

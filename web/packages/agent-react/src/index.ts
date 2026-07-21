// ============================== React 绑定 ==============================
export { BladeProvider, useBladeClient } from "./context"
export type { BladeProviderProps } from "./context"
export { useAgentSession } from "./hooks/use-agent-session"
export type { UseAgentSessionOptions, UseAgentSessionResult } from "./hooks/use-agent-session"

// ============================== 聊天界面 ==============================
export { ChatView } from "./components/ChatView"
export type {
  ChatViewClassNames,
  ChatViewProps,
  ChatViewRenderers,
  ChatViewSlots,
} from "./components/ChatView"
export { MarkdownContent } from "./components/MarkdownContent"
export type { MarkdownContentProps } from "./components/MarkdownContent"
export type { ToolCallRenderer } from "./components/ToolCallBlock"

// ============================== 客户端全量转出 ==============================
// 方便接入方只装一个包：agent-client 的全部公共面从这里原样可用。
export * from "@blade-hq/agent-client"

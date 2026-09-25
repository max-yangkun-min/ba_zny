/**
 * 内置 Web 的聊天视图：agent-react 的 ChatPanel + 内置 Web 的完整聊天环境 + 会话模式（规划 / 执行）。
 * 组件本身只有 agent-react 那一份；这里只接内置 Web 的状态。
 */
import { ChatPanel, type ChatPanelProps } from "@blade-hq/agent-react/internal"
import { useCallback } from "react"
import { useAgentSession } from "../runtime/use-agent-session"
import { useSessionMode, useSessionStore } from "../stores/session-store"
import { ChatRuntimeEnvironment } from "./chat-environment"

export type ChatViewProps = Omit<ChatPanelProps, "mode" | "onToggleMode">

export function ChatView(props: ChatViewProps) {
  const { sessionId } = props
  // 聊天视图在显示期间持有这个会话（订阅、加载历史）：会话登记表只保留有人持有的实例，
  // 调用方不必事先激活它
  useAgentSession(sessionId)
  const mode = useSessionMode(sessionId)
  const toggleMode = useCallback(
    () => useSessionStore.getState().togglePlanningMode(sessionId),
    [sessionId],
  )
  return (
    <ChatRuntimeEnvironment>
      <ChatPanel {...props} mode={mode} onToggleMode={toggleMode} />
    </ChatRuntimeEnvironment>
  )
}

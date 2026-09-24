/**
 * 方案布局用的聊天 hook：持有会话，返回消息、运行状态和发送 / 停止 / 队列动作。
 *
 * 内置 Web 自己的界面直接用 `useAgentSession` + `useChatActions`；这个 hook 留给运行时加载的
 * 方案布局——内置技能 `layout_editor` 教智能体在生成的布局里写 `useChat(sessionId)`
 * （经 `solution_layout_builder.py` 的 `@blade-hq/agent-kit/react` 转出），名字和返回字段要保持可用。
 */
import { useAgentSession } from "./use-agent-session"
import { useChatActions } from "./use-chat-actions"

export function useChat(sessionId: string) {
  const { state } = useAgentSession(sessionId)
  const actions = useChatActions(sessionId)
  return {
    ...actions,
    messages: state.messages,
    isStreaming: state.isStreaming,
    queue: state.queue,
  }
}

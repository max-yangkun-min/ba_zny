import {
  isAgentBrowserShutdownToolCall,
  isAgentBrowserToolCall,
} from "@/agent/lib/agent-browser-command"
import type { ChatMessage } from "@/agent/schemas/message"
import { useEffect, useMemo, useState } from "react"

/**
 * 智能体有没有用过沙盒浏览器（决定页签是否出现），以及此刻是否正在
 * 操作浏览器。从 RightPanel 原样搬出。
 */
export function useAgentMirrorUsage({
  activeSessionId,
  messages,
  isStreaming,
}: {
  activeSessionId: string | null | undefined
  messages: ChatMessage[]
  isStreaming: boolean
}) {
  // 「AI 正在使用电脑」只在智能体真的开过沙盒里的浏览器之后才出现。判定直接读
  // 会话消息里的工具调用参数，所以流式和历史加载得出同一个结论。一旦成立就锁定，
  // 既避免长会话每帧重扫，也避免页签在智能体切换动作时闪现又消失。
  const [agentUsedBrowser, setAgentUsedBrowser] = useState(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: 换会话即重置，activeSessionId 是触发源
  useEffect(() => {
    setAgentUsedBrowser(false)
  }, [activeSessionId])
  useEffect(() => {
    if (agentUsedBrowser) return
    const used = messages.some((message) =>
      message.tool_calls?.some((toolCall) => isAgentBrowserToolCall(toolCall.arguments)),
    )
    if (used) setAgentUsedBrowser(true)
  }, [agentUsedBrowser, messages])
  // 「AI 正在使用电脑」这句文案只在智能体**此刻**真的在操作浏览器时才该出现——
  // agentUsedBrowser 只管页签存不存在（历史上用过、粘住不消失，理由见上面注释），
  // 这里另外算一个当下是否活跃的信号，跟它分开。判定复用 ToolCallInfo.status（流式
  // 增量与历史重放共用同一个 builder 产出，两条路径天然一致，不需要另起一套状态）：
  // 有一条浏览器相关的工具调用还处于 pending 且不是纯 chrome shutdown。额外挂
  // isStreaming 兜底——会话流已经结束（比如刷新前中断）时不该显示"正在使用"。
  const agentBrowserActive = useMemo(() => {
    if (!isStreaming) return false
    return messages.some((message) =>
      message.tool_calls?.some(
        (toolCall) =>
          toolCall.status === "pending" &&
          isAgentBrowserToolCall(toolCall.arguments) &&
          !isAgentBrowserShutdownToolCall(toolCall.arguments),
      ),
    )
  }, [isStreaming, messages])

  return { agentUsedBrowser, agentBrowserActive }
}

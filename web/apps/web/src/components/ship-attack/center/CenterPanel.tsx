import {
  getSocket,
  useChat,
  useChatStore,
  useSessionStore,
  useSkills,
  type ChatMessage,
} from "@agent/core"
import { MessageList } from "@agent/core/chat"
import { PlanVisualization, extractLatestPlanMessages } from "@agent/core/plan"
import { BrainCircuit, MessageSquare } from "lucide-react"
import { useCallback, useMemo } from "react"

const EMPTY_MESSAGES: ChatMessage[] = []

export function CenterPanel() {
  const sessionId = useSessionStore((s) => s.activeSessionId)
  const mode = useSessionStore((s) => (sessionId ? (s.modes[sessionId] ?? "planning") : "planning"))

  if (!sessionId) {
    return (
      <div className="flex h-full flex-col items-center justify-center text-[hsl(var(--muted-foreground))]">
        <MessageSquare size={32} className="mb-2 opacity-40" />
        <span className="text-sm">选择或创建一个会话</span>
      </div>
    )
  }

  if (mode === "planning") {
    return <PlanningView sessionId={sessionId} />
  }

  return <ExecutingView sessionId={sessionId} />
}

function PlanningView({ sessionId }: { sessionId: string }) {
  const messages = useChatStore((s) => s.messages[sessionId] ?? EMPTY_MESSAGES)
  const isStreaming = useChatStore((s) => s.isStreaming[sessionId] ?? false)
  const sessionStatus = useSessionStore(
    (s) => s.sessions.find((ss) => ss.id === sessionId)?.status,
  )
  const mode = useSessionStore((s) => s.modes[sessionId] ?? "planning")
  const allSkills = useSkills()

  const planMessages = useMemo(() => extractLatestPlanMessages(messages), [messages])
  const allSkillNames = useMemo(() => allSkills.map((skill) => skill.name), [allSkills])

  const onAnswer = useCallback(
    (message: string) => {
      getSocket().send(sessionId, message, mode)
    },
    [mode, sessionId],
  )

  if (planMessages.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center text-[hsl(var(--muted-foreground))]">
        <BrainCircuit size={32} className="mb-2 opacity-40" />
        <span className="text-sm">规划阶段</span>
        <span className="mt-1 text-xs">发送消息后将显示规划可视化</span>
      </div>
    )
  }

  return (
    <div className="h-full overflow-y-auto p-4">
      <PlanVisualization
        messages={planMessages}
        allSkillNames={allSkillNames}
        onAnswer={onAnswer}
        sessionStatus={sessionStatus}
        isStreaming={isStreaming}
      />
    </div>
  )
}

function ExecutingView({ sessionId }: { sessionId: string }) {
  const session = useSessionStore((s) => s.sessions.find((ss) => ss.id === sessionId))
  const mode = useSessionStore((s) => s.modes[sessionId] ?? "planning")
  const {
    messages,
    isStreaming,
    streamingText,
    streamingReasoning,
    streamingLoopName,
    send,
  } = useChat(sessionId)

  const onConfirmPlan = useCallback(
    (action: "execute" | "revise", text?: string) => {
      if (action === "execute") {
        send("计划已确认，开始执行", "executing")
      } else if (text) {
        send(text, "planning")
      }
    },
    [send],
  )

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <MessageList
        sessionId={sessionId}
        messages={messages}
        streamingText={streamingText}
        streamingReasoning={streamingReasoning}
        streamingLoopName={streamingLoopName}
        isStreaming={isStreaming}
        onAnswer={(msg) => send(msg, mode)}
        sessionStatus={session?.status}
        onConfirmPlan={onConfirmPlan}
      />
    </div>
  )
}

import { ChatView } from "@blade-hq/agent-kit/chat"
import { useSessionStore, useUiBridgeStore } from "@blade-hq/agent-kit/react"
import { useEffect, useRef } from "react"

interface ChatPanelProps {
  sessionId: string
}

const DEFAULT_DRAFT = "开始执行航母编队多轴反舰饱和打击推演。"
const DEFAULT_DRAFT_DELAY_MS = 100

export function ChatPanel({ sessionId }: ChatPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    useSessionStore.getState().setActiveSession(sessionId)

    const timer = window.setTimeout(() => {
      const editor = panelRef.current?.querySelector<HTMLElement>("[contenteditable='true']")
      const currentText = editor?.textContent?.trim() ?? ""

      if (!currentText) {
        useUiBridgeStore.getState().addDraftAppend(sessionId, DEFAULT_DRAFT)
      }
    }, DEFAULT_DRAFT_DELAY_MS)

    return () => window.clearTimeout(timer)
  }, [sessionId])

  return (
    <div
      ref={panelRef}
      data-theme="light"
      className="flex flex-1 flex-col min-h-0 overflow-hidden"
    >
      <ChatView sessionId={sessionId} />
    </div>
  )
}

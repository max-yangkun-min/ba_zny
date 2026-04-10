import { getSocket, getTextContent, type MessageContent, useSessionStore } from "@agent/core"
import { useEffect } from "react"
import { useLocation } from "wouter"
import { HomeContent } from "../components/home/HomeContent"
import { HomeSidebar } from "../components/home/HomeSidebar"

export function HomePage() {
  const clearActiveSession = useSessionStore((state) => state.clearActiveSession)
  const createSession = useSessionStore((state) => state.createSession)
  const updateSessionIntent = useSessionStore((state) => state.updateSessionIntent)
  const setMode = useSessionStore((state) => state.setMode)
  const [, navigate] = useLocation()

  useEffect(() => {
    clearActiveSession()
  }, [clearActiveSession])

  const handleSend = async (message: MessageContent, isPlanningMode: boolean) => {
    const rawIntent = getTextContent(message).trim() || "新会话"
    const intent = Array.from(rawIntent).slice(0, 20).join("")
    const mode = isPlanningMode ? "planning" : "executing"

    try {
      const sessionId = await createSession(intent)
      updateSessionIntent(sessionId, intent)
      setMode(sessionId, mode)
      getSocket().send(sessionId, message, mode)
      navigate(`/chat/${sessionId}`)
    } catch (error) {
      console.error("[home] failed to create session", error)
      throw error
    }
  }

  return (
    <div className="flex h-screen w-full overflow-hidden bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <HomeSidebar />
      <main className="flex min-w-0 flex-1 items-center justify-center bg-[hsl(var(--background))] px-6 py-10">
        <HomeContent onSendMessage={handleSend} />
      </main>
    </div>
  )
}

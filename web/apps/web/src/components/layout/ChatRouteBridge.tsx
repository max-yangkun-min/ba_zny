import { sessionsApi, useSessionStore } from "@agent/core"
import { useEffect, useState } from "react"
import { useLocation } from "wouter"
import { AppShell } from "./AppShell"

type ChatRouteBridgeProps = {
  sessionId: string
}

export function ChatRouteBridge({ sessionId }: ChatRouteBridgeProps) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const [isReady, setIsReady] = useState(false)
  const [, navigate] = useLocation()

  useEffect(() => {
    let cancelled = false
    setIsReady(false)

    const syncSession = async () => {
      const sessionStore = useSessionStore.getState()

      if (sessionStore.activeSessionId === sessionId) {
        if (!cancelled) {
          setIsReady(true)
        }
        return
      }

      let hasSession = sessionStore.sessions.some((session) => session.id === sessionId)

      if (!hasSession) {
        try {
          await sessionStore.fetchSessions()
          hasSession = useSessionStore.getState().sessions.some((session) => session.id === sessionId)
        } catch {
          // 列表加载失败，继续尝试直接获取
        }

        if (!hasSession) {
          try {
            const sharedSession = await sessionsApi.getSession(sessionId)
            if (sharedSession && !cancelled) {
              useSessionStore.getState().registerCreatedSession(sharedSession)
              hasSession = true
            }
          } catch {
            if (!cancelled) {
              navigate("/chat", { replace: true })
            }
            return
          }
        }
      }

      if (!hasSession || cancelled) {
        if (!cancelled) {
          navigate("/chat", { replace: true })
        }
        return
      }

      try {
        if (cancelled) return
        useSessionStore.getState().setActiveSession(sessionId)
      } catch {
        if (!cancelled) {
          navigate("/chat", { replace: true })
        }
        return
      }

      if (!cancelled) {
        setIsReady(true)
      }
    }

    void syncSession()

    return () => {
      cancelled = true
    }
  }, [navigate, sessionId])

  if (!isReady || sessionId !== activeSessionId) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
        <p>加载会话中...</p>
      </div>
    )
  }

  return <AppShell />
}

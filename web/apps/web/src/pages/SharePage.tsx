import {
  ChatView,
  sessionsApi,
  useChatStore,
  useSessionStore,
} from "@blade-hq/agent-kit/react"
import { useEffect, useMemo, useState } from "react"

type SharePageProps = {
  token: string
}

type ShareState = "loading" | "ready" | "gone" | "error"

export function SharePage({ token }: SharePageProps) {
  const sessionId = useMemo(() => `share:${token}`, [token])
  const [state, setState] = useState<ShareState>("loading")

  useEffect(() => {
    let cancelled = false
    setState("loading")

    const loadSharedSession = async () => {
      try {
        const turns = await sessionsApi.getSharedSession(token)
        if (cancelled) return
        const now = new Date().toISOString()
        useSessionStore.getState().registerCreatedSession({
          id: sessionId,
          intent: "分享会话",
          status: "completed",
          created_at: now,
          updated_at: now,
          shared: true,
          viewer_role: "viewer",
        })
        useChatStore.getState().setTurns(sessionId, turns)
        setState("ready")
      } catch (error) {
        if (cancelled) return
        const message = error instanceof Error ? error.message : ""
        setState(message.includes("expired") ? "gone" : "error")
      }
    }

    void loadSharedSession()

    return () => {
      cancelled = true
      useChatStore.getState().clearMessages(sessionId)
    }
  }, [sessionId, token])

  if (state === "loading") {
    return <ShareShell>加载会话中...</ShareShell>
  }

  if (state === "gone") {
    return <ShareShell>分享链接已失效</ShareShell>
  }

  if (state === "error") {
    return <ShareShell>无法打开分享链接</ShareShell>
  }

  return (
    <div className="flex h-screen flex-col bg-[hsl(var(--background))]">
      <header className="flex h-14 items-center border-b border-[hsl(var(--border))] bg-header-bg px-5">
        <img src="/images/logo-dark.png" alt="Blade AI" className="h-7 dark:block" />
      </header>
      <ChatView sessionId={sessionId} />
    </div>
  )
}

function ShareShell({ children }: { children: string }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-[hsl(var(--background))] text-sm text-[hsl(var(--muted-foreground))]">
      <p>{children}</p>
    </div>
  )
}

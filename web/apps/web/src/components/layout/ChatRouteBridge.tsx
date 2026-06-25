import { apiFetchText, sessionsApi, useSessionStore, useUiBridgeStore, useUiStore } from "@blade-hq/agent-kit/react"
import type { ReactNode } from "react"
import { useEffect, useState } from "react"
import { useLocation } from "wouter"
import { AppShell } from "./AppShell"

type ChatRouteBridgeProps = {
  sessionId: string
  redirectSolutionSessions?: boolean
  renderShell?: () => ReactNode
}

export function ChatRouteBridge({ sessionId, redirectSolutionSessions = true, renderShell }: ChatRouteBridgeProps) {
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

      const routeSolutionSession = (solutionId: string | null | undefined) => {
        if (!redirectSolutionSessions || !solutionId) {
          return false
        }
        navigate(`/sol/${solutionId}/sess/${sessionId}`)
        return true
      }

      let existingSession = sessionStore.sessions.find((session) => session.id === sessionId)
      if (routeSolutionSession(existingSession?.solution_id)) {
        return
      }
      let hasSession = Boolean(existingSession)

      if (!hasSession) {
        try {
          await sessionStore.fetchSessions()
          existingSession = useSessionStore.getState().sessions.find((session) => session.id === sessionId)
          if (routeSolutionSession(existingSession?.solution_id)) {
            return
          }
          hasSession = Boolean(existingSession)
        } catch {
          // 列表加载失败，继续尝试直接获取
        }

        if (!hasSession) {
          try {
            const sharedSession = await sessionsApi.getSession(sessionId)
            if (sharedSession && !cancelled) {
              if (routeSolutionSession(sharedSession.solution_id)) {
                return
              }
              useSessionStore.getState().registerCreatedSession(sharedSession)
              hasSession = true
            }
          } catch {
            if (!cancelled) {
              navigate("/chat")
            }
            return
          }
        }
      }

      if (!hasSession || cancelled) {
        if (!cancelled) {
          navigate("/chat")
        }
        return
      }

      try {
        if (cancelled) return
        useSessionStore.getState().setActiveSession(sessionId)
      } catch {
        if (!cancelled) {
          navigate("/chat")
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
  }, [navigate, redirectSolutionSessions, sessionId])

  useEffect(() => {
    if (!isReady || activeSessionId !== sessionId) {
      return
    }

    const handleDebugShortcut = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "d") {
        return
      }
      event.preventDefault()
      window.open(`/debug/${activeSessionId}`, "_blank", "noopener")
    }

    window.addEventListener("keydown", handleDebugShortcut)
    return () => {
      window.removeEventListener("keydown", handleDebugShortcut)
    }
  }, [activeSessionId, isReady, sessionId])

  useEffect(() => {
    if (!isReady || activeSessionId !== sessionId) {
      return
    }

    const consumeBridgePayload = (storageKey: string, options?: { acceptContext?: boolean }) => {
      const acceptContext = options?.acceptContext ?? true
      const raw = localStorage.getItem(storageKey)
      if (!raw) {
        return
      }
      localStorage.removeItem(storageKey)
      try {
        const data = JSON.parse(raw) as {
          context?: { label: string; content: string }
          draftAppend?: string | null
        }
        const bridgeStore = useUiBridgeStore.getState()
        if (acceptContext && data.context) {
          bridgeStore.addPendingContext(sessionId, data.context)
        }
        if (data.draftAppend) {
          bridgeStore.addDraftAppend(sessionId, data.draftAppend)
        }
      } catch {
        // ignore parse error
      }
    }

    consumeBridgePayload(`agent-board-project-session-init:${sessionId}`, { acceptContext: false })
    consumeBridgePayload(`factory-v2-project-session-init:${sessionId}`, { acceptContext: false })
    consumeBridgePayload(`extract_skill:${sessionId}`)
    consumeBridgePayload(`generate_app:${sessionId}`)
  }, [activeSessionId, isReady, sessionId])

  useEffect(() => {
    if (!isReady || activeSessionId !== sessionId) {
      return
    }
    let cancelled = false

    const loadScenarioPreviewArtifacts = async () => {
      try {
        const raw = await apiFetchText(
          `/api/sessions/${sessionId}/files/${encodeURIComponent(".agent/scenario/config.json")}`,
        )
        if (cancelled) return
        const previewItems = parseScenarioPreviewItems(raw)
        if (previewItems.length === 0) return

        const { upsertArtifact } = useUiStore.getState()
        for (const [index, item] of previewItems.entries()) {
          upsertArtifact(
            {
              type: "url",
              content: item.url,
              title: item.name,
              key: `scenario-preview:${item.url}`,
            },
            { reveal: true, activate: index === 0 },
          )
        }
      } catch {
        // ignore: no scenario config / malformed config should not block chat
      }
    }

    void loadScenarioPreviewArtifacts()
    return () => {
      cancelled = true
    }
  }, [activeSessionId, isReady, sessionId])

  if (!isReady || sessionId !== activeSessionId) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
        <p>加载会话中...</p>
      </div>
    )
  }

  return renderShell ? renderShell() : <AppShell />
}

function parseScenarioPreviewItems(raw: string): Array<{ name: string; url: string }> {
  const parsed = JSON.parse(raw) as { preview_urls?: unknown; previewUrls?: unknown; urls?: unknown }
  const source = Array.isArray(parsed.preview_urls)
    ? parsed.preview_urls
    : Array.isArray(parsed.previewUrls)
      ? parsed.previewUrls
      : Array.isArray(parsed.urls)
        ? parsed.urls
        : []

  const normalized: Array<{ name: string; url: string }> = []
  const seen = new Set<string>()
  for (const item of source) {
    if (typeof item !== "object" || item === null) continue
    const candidate = item as { name?: unknown; url?: unknown }
    const name = typeof candidate.name === "string" ? candidate.name.trim() : ""
    const url = typeof candidate.url === "string" ? candidate.url.trim() : ""
    if (!url) continue
    const key = `${name}__${url}`
    if (seen.has(key)) continue
    seen.add(key)
    normalized.push({
      name: name || "场景预览",
      url,
    })
  }
  return normalized
}

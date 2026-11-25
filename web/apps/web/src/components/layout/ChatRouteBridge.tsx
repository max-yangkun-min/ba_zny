import {
  fetchSessionDetail,
  findCachedSession,
  getSocket,
  sendSessionMessage,
  useConnectionStore,
  useSessionStore,
  composerChannels,
} from "@/agent"
import { getConnectionPrompt, parseConnectionProvider } from "@/agent/lib/connection-prompts"
import { useIsMobile } from "@/hooks/use-is-mobile"
import { useEffect, useRef, useState } from "react"
import { useLocation, useSearch } from "wouter"
import { toast } from "sonner"
import { usePackProfileStore } from "@/agent/stores/pack-profile-store"
import { AppShell } from "./AppShell"
import { PageLoadingSkeleton } from "./PageLoadingSkeleton"
import { MobileChatPage } from "../mobile/MobileChatPage"
import { isGeneralChatSolutionId } from "../session/session-list-utils"
import { solutionRouteSegment } from "@/lib/solution-route"
import { markHopNavigation } from "@/lib/site-visits"
import { useOpenSessionFileQuery } from "../session/use-open-session-file-query"

type ChatRouteBridgeProps = {
  sessionId: string
  redirectSolutionSessions?: boolean
}

const connectionPromptsInFlight = new Set<string>()
export function ChatRouteBridge({ sessionId, redirectSolutionSessions = true }: ChatRouteBridgeProps) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const connectionStatus = useConnectionStore((state) => state.status)
  const isMobile = useIsMobile()
  const [isReady, setIsReady] = useState(false)
  const displayedSessionIdRef = useRef<string | null>(null)
  const [location, navigate] = useLocation()
  useOpenSessionFileQuery(sessionId)
  const search = useSearch()
  const rightTarget = new URLSearchParams(search).get("right_panel")
  const missingMiniapp = usePackProfileStore(({ profile }) =>
    Boolean(profile && rightTarget?.includes(".") &&
      !profile.regions.right?.some((entry) => entry.kind === "iframe" && entry.id === rightTarget)),
  )
  useEffect(() => {
    if (missingMiniapp) {
      toast.info("这个小程序当前不可用", { id: "miniapp-unavailable" })
      navigate("/chat", { replace: true })
    }
  }, [missingMiniapp, navigate])


  useEffect(() => {
    if (!isReady || activeSessionId !== sessionId || connectionStatus !== "connected") return
    const url = new URL(window.location.href)
    const provider = parseConnectionProvider(url.searchParams.get("connect"))
    if (!provider) return
    if (provider === "feishu") {
      navigate("/connectors", { replace: true })
      return
    }
    const requestKey = `${sessionId}:${provider}`
    if (connectionPromptsInFlight.has(requestKey)) return
    connectionPromptsInFlight.add(requestKey)

    void sendSessionMessage(sessionId, getConnectionPrompt(provider), "executing")
      .then((accepted) => {
        if (!accepted) return
        const currentUrl = new URL(window.location.href)
        if (parseConnectionProvider(currentUrl.searchParams.get("connect")) !== provider) return
        currentUrl.searchParams.delete("connect")
        window.history.replaceState(
          window.history.state,
          "",
          `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`,
        )
      })
      .finally(() => connectionPromptsInFlight.delete(requestKey))
  }, [activeSessionId, connectionStatus, isReady, sessionId, navigate])

  useEffect(() => {
    let cancelled = false
    setIsReady(false)

    const routeSolutionSession = (solutionId: string | null | undefined) => {
      if (!redirectSolutionSessions || !solutionId || isGeneralChatSolutionId(solutionId)) {
        return false
      }
      markHopNavigation(location)
      navigate(`/sol/${solutionRouteSegment(solutionId)}/sess/${sessionId}${window.location.search}`)
      return true
    }

    const syncSession = async () => {
      const sessionStore = useSessionStore.getState()

      if (sessionStore.activeSessionId === sessionId) {
        if (!cancelled) {
          setIsReady(true)
        }
        return
      }

      const existingSession = findCachedSession(sessionId)
      if (existingSession?.scheduled_task_id) {
        navigate(`/tasks/scheduled/${encodeURIComponent(existingSession.scheduled_task_id)}`)
        return
      }
      if (routeSolutionSession(existingSession?.solution_id)) {
        return
      }
      let hasSession = Boolean(existingSession)

      if (!hasSession) {
        try {
          const sessionDetail = await fetchSessionDetail(sessionId)
          if (sessionDetail && !cancelled) {
            if (sessionDetail.scheduled_task_id) {
              navigate(`/tasks/scheduled/${encodeURIComponent(sessionDetail.scheduled_task_id)}`)
              return
            }
            if (routeSolutionSession(sessionDetail.solution_id)) {
              return
            }
            hasSession = true
          }
        } catch {
          if (!cancelled) {
            navigate("/chat")
          }
          return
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
  }, [location, navigate, redirectSolutionSessions, sessionId])

  // A plain conversation can be upgraded in place (for example when the user
  // agrees to save it as a software-factory project). The server reports the
  // new project on `session:updated`; re-read the session so its new Solution
  // takes over the route instead of staying in the ordinary chat shell.
  useEffect(() => {
    return getSocket().onSessionUpdated((data) => {
      if (data.session_id !== sessionId || data.project_id == null) return
      void fetchSessionDetail(sessionId).then((sessionDetail) => {
        if (!sessionDetail) return
        const solutionId = sessionDetail.solution_id
        if (!solutionId || isGeneralChatSolutionId(solutionId)) return
        markHopNavigation(location)
        navigate(
          `/sol/${solutionRouteSegment(solutionId)}/sess/${sessionId}${window.location.search}`,
        )
      })
    })
  }, [location, navigate, sessionId])

  useEffect(() => {
    if (!isReady || activeSessionId !== sessionId) {
      return
    }

    const handleDebugShortcut = (event: KeyboardEvent) => {
      if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey || event.code !== "KeyD") {
        return
      }
      event.preventDefault()
      if (!event.repeat) {
        window.open(`/debug/${activeSessionId}`, "_blank", "noopener")
      }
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
          send?: boolean | null
        }
        const bridgeStore = composerChannels
        if (acceptContext && data.context) {
          bridgeStore.addPendingContext(sessionId, data.context)
        }
        if (data.draftAppend) {
          bridgeStore.addDraftAppend(sessionId, data.draftAppend)
        }
        if (data.send) {
          bridgeStore.addSendRequest(sessionId)
        }
      } catch {
      }
    }

    consumeBridgePayload(`agent-board-project-session-init:${sessionId}`, { acceptContext: false })
    consumeBridgePayload(`extract_skill:${sessionId}`)
    consumeBridgePayload(`generate_app:${sessionId}`)
  }, [activeSessionId, isReady, sessionId])

  const targetReady = isReady && sessionId === activeSessionId
  if (targetReady) {
    displayedSessionIdRef.current = sessionId
  }
  const shownSessionId = targetReady
    ? sessionId
    : displayedSessionIdRef.current !== null && displayedSessionIdRef.current === activeSessionId
      ? activeSessionId
      : null
  if (!shownSessionId) {
    return <PageLoadingSkeleton label="正在加载会话" />
  }

  return isMobile
    ? <MobileChatPage key={shownSessionId} rightTarget={targetReady ? rightTarget : null} />
    : <AppShell key={shownSessionId} />
}

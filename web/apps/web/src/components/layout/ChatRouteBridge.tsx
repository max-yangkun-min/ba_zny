import {
  apiFetchText,
  fetchSessionDetail,
  findCachedSession,
  sendSessionMessage,
  useConnectionStore,
  useSessionStore,
  useUiBridgeStore,
  useUiStore,
} from "@/agent"
import { getConnectionPrompt, parseConnectionProvider } from "@/agent/lib/connection-prompts"
import { useIsMobile } from "@/hooks/use-is-mobile"
import { useEffect, useRef, useState } from "react"
import { useLocation } from "wouter"
import { AppShell } from "./AppShell"
import { PageLoadingSkeleton } from "./PageLoadingSkeleton"
import { MobileChatPage } from "../mobile/MobileChatPage"
import { isGeneralChatSolutionId } from "../session/session-list-utils"
import { solutionRouteSegment } from "@/lib/solution-route"
import { markHopNavigation } from "@/lib/site-visits"
import { useRenderModeStore } from "@/stores/render-mode-store"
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
  const renderMode = useRenderModeStore((state) => state.renderMode)
  const [isReady, setIsReady] = useState(false)
  // 最近一次真正显示出来的会话，切换期间用来保留原内容。
  const displayedSessionIdRef = useRef<string | null>(null)
  const [location, navigate] = useLocation()
  useOpenSessionFileQuery(sessionId)

  useEffect(() => {
    if (!isReady || activeSessionId !== sessionId || connectionStatus !== "connected") return
    const url = new URL(window.location.href)
    const provider = parseConnectionProvider(url.searchParams.get("connect"))
    if (!provider) return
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
  }, [activeSessionId, connectionStatus, isReady, sessionId])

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
        if (!redirectSolutionSessions || !solutionId || isGeneralChatSolutionId(solutionId)) {
          return false
        }
        // 把 /chat/<id> 改写成它的规范地址：中间路径不计 PV，只计最终落地页。
        markHopNavigation(location)
        navigate(`/sol/${solutionRouteSegment(solutionId)}/sess/${sessionId}${window.location.search}`)
        return true
      }

      // 已加载的列表行或详情缓存里有这个会话（例如刚新建、从侧栏点进来）就不再请求详情。
      const existingSession = findCachedSession(sessionId)
      if (routeSolutionSession(existingSession?.solution_id)) {
        return
      }
      let hasSession = Boolean(existingSession)

      if (!hasSession) {
        try {
          // 取到的详情写进会话缓存；随后 setActiveSession 触发的会话 bootstrap 复用这一份，不再重复请求。
          const sessionDetail = await fetchSessionDetail(sessionId)
          if (sessionDetail && !cancelled) {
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

  useEffect(() => {
    if (renderMode === "lite") return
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
  }, [activeSessionId, renderMode, isReady, sessionId])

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
        const bridgeStore = useUiBridgeStore.getState()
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
        // ignore parse error
      }
    }

    consumeBridgePayload(`agent-board-project-session-init:${sessionId}`, { acceptContext: false })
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
            { reveal: true, activate: index === 0, source: "system" },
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

  const targetReady = isReady && sessionId === activeSessionId
  if (targetReady) {
    displayedSessionIdRef.current = sessionId
  }
  // 切换会话时，目标会话就绪前继续显示当前已显示的会话（外壳与原内容都不动），就绪后
  // 一次换过去；没有已显示的会话（从首页进入、深链首次打开）才显示骨架（外壳内只占主区）。
  const shownSessionId = targetReady
    ? sessionId
    : displayedSessionIdRef.current !== null && displayedSessionIdRef.current === activeSessionId
      ? activeSessionId
      : null
  if (!shownSessionId) {
    return <PageLoadingSkeleton label="正在加载会话" />
  }

  // 路由是否需要把 Solution 会话改写到 /sol/...，和最终采用哪套移动布局是两件事。
  // DefaultLayout 会关闭重定向，但在手机上仍应使用键盘感知的 MobileShell。
  // 以会话为 key：每个会话的聊天列与文件区各自一份组件状态，换会话时整体重建，
  // 不把上一个会话的展开目录、预览页签带过去（外壳在路由外层，不受影响）。
  return isMobile ? <MobileChatPage key={shownSessionId} /> : <AppShell key={shownSessionId} />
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

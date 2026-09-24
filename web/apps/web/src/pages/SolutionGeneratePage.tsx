import {
  type MessageContent,
  type MessageContentPart,
  sendSessionMessage,
  sessionRegistry,
  sessionsApi,
  useSessionHandle,
  useSessionStore,
  useUiBridgeStore,
  useUiStore,
} from "@/agent"
import {
  DiffAttachment,
  QuoteAttachment,
  useCoEditStore,
} from "@agent/collab-editor"
import { useQuery } from "@tanstack/react-query"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useLocation, useParams } from "wouter"
import { ResizablePanel, ResizablePanelGroup } from "@blade-hq/ui/composites/resizable"
import { PanelSeparator, useCollapsiblePanel } from "@/components/layout/ResizeHandle"
import { GlobalHeader } from "../components/layout/GlobalHeader"
import { SolutionGeneratePanel } from "../components/layout/SolutionGeneratePanel"
import { CenterPanel } from "../components/layout/CenterPanel"
import { SolutionLeftPanel } from "../components/solution-generate/SolutionLeftPanel"
import { appendDiffText } from "../components/solution-generate/solution-utils"

type SolutionGenerateWorkspaceProps = {
  sessionId?: string
  initialMessage?: string | null
}

export function SolutionGenerateWorkspace({
  sessionId: sessionIdOverride,
  initialMessage: initialMessageOverride,
}: SolutionGenerateWorkspaceProps = {}) {
  const [, setLocation] = useLocation()
  const { id } = useParams()
  const sessionId = sessionIdOverride ?? id

  const embedMode = new URLSearchParams(window.location.search).get("embed") === "1"

  // Get session info for solution creator workspace
  const { data: sessionInfo } = useQuery({
    queryKey: ["session", sessionId, "skill-creator"],
    queryFn: () => sessionsApi.getSession(sessionId!),
    enabled: !!sessionId && initialMessageOverride === undefined,
  })
  const initialMessage = initialMessageOverride ?? sessionInfo?.solution?.initial_message ?? null

  const pendingDiffMap = useCoEditStore((state) => state.pendingDiffs)
  const diffStatus = useCoEditStore((state) => state.diffStatus)
  const pendingQuotes = useCoEditStore((state) => state.pendingQuotes)
  const removeDiff = useCoEditStore((state) => state.removeDiff)
  const removeQuote = useCoEditStore((state) => state.removeQuote)
  const clearDiffs = useCoEditStore((state) => state.clearDiffs)
  const clearQuotes = useCoEditStore((state) => state.clearQuotes)
  const finalizeSentDiffs = useCoEditStore((state) => state.finalizeSentDiffs)
  const finalizeSentQuotes = useCoEditStore((state) => state.finalizeSentQuotes)
  const resetDiffStatus = useCoEditStore((state) => state.resetDiffStatus)
  const pendingDiffs = useMemo(() => Object.values(pendingDiffMap), [pendingDiffMap])

  // Track initialization per session to prevent StrictMode double-execution
  const initializedSessionRef = useRef<string | null>(null)
  const coEditSessionRef = useRef<string | null>(null)
  // 快照「是否要自动发开场白」：本 effect 因等待 sessionInfo 会重跑，只在第一次进来时读一次并锁定。
  const autoStartRef = useRef<{ session: string; value: boolean } | null>(null)

  // Initialize session and trigger the first assistant reply on mount
  useEffect(() => {
    if (!sessionId || initializedSessionRef.current === sessionId) return

    const sessionStore = useSessionStore.getState()
    if (autoStartRef.current?.session !== sessionId) {
      autoStartRef.current = { session: sessionId, value: sessionRegistry.hasAutoStart(sessionId) }
    }
    const shouldAutoStart = autoStartRef.current.value
    sessionStore.setMode(sessionId, "executing")
    sessionStore.setActiveSession(sessionId)

    if (shouldAutoStart && initialMessageOverride === undefined && sessionInfo === undefined) {
      return
    }

    initializedSessionRef.current = sessionId

    // 真正发送时才领取资格：等待详情期间首屏加载完成、离开再回来都不会丢失或重复。
    if (shouldAutoStart && initialMessage && sessionRegistry.consumeAutoStart(sessionId)) {
      const storageKey = `pending_files:${sessionId}`
      const raw = sessionStorage.getItem(storageKey)
      sessionStorage.removeItem(storageKey)

      let message: MessageContent = initialMessage
      if (raw) {
        try {
          const fileNames = JSON.parse(raw) as string[]
          if (fileNames.length > 0) {
            const parts: MessageContentPart[] = [
              { type: "text" as const, text: initialMessage },
              ...fileNames.map((name) => ({
                type: "text" as const,
                text: `[附件: ${name}] 已上传到工作区路径: ./${name}`,
              })),
            ]
            message = parts
          }
        } catch {
          // ignore parse error
        }
      }

      void sendSessionMessage(sessionId, message, "executing")
    }

    // 从 localStorage 恢复"提取Solution"传递的上下文和补充要求（跨窗口）
    const extractKey = `extract_skill:${sessionId}`
    const extractRaw = localStorage.getItem(extractKey)
    if (extractRaw) {
      localStorage.removeItem(extractKey)
      try {
        const data = JSON.parse(extractRaw) as {
          context?: { label: string; content: string }
          draftAppend?: string | null
        }
        const bridgeStore = useUiBridgeStore.getState()
        if (data.context) {
          bridgeStore.addPendingContext(sessionId, data.context)
        }
        if (data.draftAppend) {
          bridgeStore.addDraftAppend(sessionId, data.draftAppend)
        }
      } catch {
        // ignore parse error
      }
    }
  }, [initialMessage, initialMessageOverride, sessionId, sessionInfo])

  useEffect(() => {
    if (!sessionId) return

    const handleDebugShortcut = (event: KeyboardEvent) => {
      if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey || event.code !== "KeyD") {
        return
      }
      event.preventDefault()
      if (!event.repeat) {
        window.open(`/debug/${sessionId}`, "_blank", "noopener")
      }
    }

    window.addEventListener("keydown", handleDebugShortcut)
    return () => {
      window.removeEventListener("keydown", handleDebugShortcut)
    }
  }, [sessionId])

  useEffect(() => {
    const previousSessionId = coEditSessionRef.current
    if (previousSessionId === null || previousSessionId !== sessionId) {
      clearDiffs()
      clearQuotes()
    }
    coEditSessionRef.current = sessionId ?? null
  }, [clearDiffs, clearQuotes, sessionId])

  // 回复结束 / 出错时结算协同编辑的待发修改：订阅会话实例的语义事件（实例由聊天视图持有）。
  const session = useSessionHandle(sessionId)
  useEffect(() => {
    if (!session) {
      return
    }

    const offChatEnd = session.on("chatEnd", ({ status }) => {
      const succeeded = status === "completed" || status === "paused"
      if (succeeded) {
        finalizeSentDiffs()
        finalizeSentQuotes()
      } else {
        resetDiffStatus()
      }
    })
    const offError = session.on("error", () => {
      resetDiffStatus()
    })
    return () => {
      offChatEnd()
      offError()
    }
  }, [finalizeSentDiffs, finalizeSentQuotes, resetDiffStatus, session])

  const renderAttachments = useCallback(() => {
    if (pendingDiffs.length === 0 && pendingQuotes.length === 0) {
      return null
    }

    return (
      <div className="flex flex-col gap-3">
        {pendingDiffs.length > 0 && (
          <DiffAttachment
            diffs={pendingDiffs}
            onRemove={removeDiff}
            isSending={diffStatus === "sending"}
          />
        )}
        {pendingQuotes.length > 0 && (
          <QuoteAttachment quotes={pendingQuotes} onRemove={removeQuote} />
        )}
      </div>
    )
  }, [diffStatus, pendingDiffs, pendingQuotes, removeDiff, removeQuote])

  const onBeforeSend = useCallback((content: MessageContent): MessageContent => {
    const coEditStore = useCoEditStore.getState()
    const diffText = coEditStore.serializeDiffsForAgent()
    const quotesText = coEditStore.serializeQuotesForAgent()

    if (!diffText && !quotesText) {
      return content
    }

    if (diffText || quotesText) {
      coEditStore.markSending()
    }

    return appendDiffText(appendDiffText(content, quotesText), diffText)
  }, [])

  const rightPanelCollapsed = useUiStore((s) => s.rightPanelCollapsed)
  const setRightPanelCollapsed = useUiStore((s) => s.setRightPanelCollapsed)
  const [isRightPanelResizing, setIsRightPanelResizing] = useState(false)
  // 面板常驻挂载，用折叠代替条件卸载才有过渡可言——跟 AppShell.tsx 右侧面板同一个修法。
  const rightPanel = useCollapsiblePanel({
    panelId: "solution-generate-right",
    open: !rightPanelCollapsed,
    onOpenChange: (open) => setRightPanelCollapsed(!open),
  })

  if (!sessionId) {
    return (
      <div className="studio flex h-screen items-center justify-center bg-background">
        <div className="text-center">
          <p className="text-lg font-medium mb-4">Missing session parameter</p>
          <button
            type="button"
            onClick={() => setLocation("/chat")}
            className="rounded px-4 py-2 bg-primary text-primary-foreground transition-colors duration-[120ms] ease-out hover:bg-[hsl(var(--swf-primary-hover))]"
          >
            Back to home
          </button>
        </div>
      </div>
    )
  }

  // In embed mode, only show center panel
  if (embedMode) {
    return (
      <div className="studio flex h-screen flex-col bg-background">
        <div className="min-h-0 flex-1">
          <CenterPanel
            renderAttachments={renderAttachments}
            onBeforeSend={onBeforeSend}
          />
        </div>
      </div>
    )
  }

  return (
    <div className="studio flex h-screen flex-col bg-background">
      <GlobalHeader />
      <div className="min-h-0 flex-1">
        <ResizablePanelGroup
          orientation="horizontal"
          className="h-full"
          onLayoutChanged={rightPanel.onLayoutChanged}
        >
          <ResizablePanel style={{ overflow: "hidden" }} defaultSize="18%" minSize="14%" collapsible>
            <SolutionLeftPanel sessionId={sessionId} />
          </ResizablePanel>
          <PanelSeparator disableDoubleClick />
          <ResizablePanel style={{ overflow: "hidden" }} defaultSize="40%" minSize="28%">
            <CenterPanel
              renderAttachments={renderAttachments}
              onBeforeSend={onBeforeSend}
              sessionId={sessionId}
            />
          </ResizablePanel>
          <PanelSeparator
            disableDoubleClick
            disabled={rightPanelCollapsed}
            onDragging={setIsRightPanelResizing}
          />
          <ResizablePanel
            id="solution-generate-right"
            panelRef={rightPanel.panelRef}
            data-motion-panel={isRightPanelResizing ? undefined : "true"}
            style={{ overflow: "hidden" }}
            defaultSize="42%"
            minSize="24%"
            collapsedSize={0}
            collapsible
          >
            {rightPanelCollapsed ? null : <SolutionGeneratePanel routeSessionId={sessionId} />}
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>
    </div>
  )
}

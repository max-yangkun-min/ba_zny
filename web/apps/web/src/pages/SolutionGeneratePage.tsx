import {
  getSocket,
  type MessageContent,
  type MessageContentPart,
  sessionsApi,
  useChatStore,
  useSessionStore,
  useUiBridgeStore,
  useUiStore,
} from "@blade-hq/agent-kit/react"
import {
  DiffAttachment,
  QuoteAttachment,
  useCoEditStore,
} from "@agent/collab-editor"
import { useQuery } from "@tanstack/react-query"
import { useCallback, useEffect, useMemo, useRef } from "react"
import { useLocation, useParams } from "wouter"
import { Panel, PanelGroup, PanelResizeHandle } from "react-resizable-panels"
import { GlobalHeader } from "../components/layout/GlobalHeader"
import { SolutionGeneratePanel } from "../components/layout/SolutionGeneratePanel"
import { CenterPanel } from "../components/layout/CenterPanel"
import { SolutionLeftPanel } from "../components/solution-generate/SolutionLeftPanel"
import { appendDiffText } from "../components/solution-generate/solution-utils"
import { useSolutionGenerateStore } from "../stores/solution-generate-store"
import { FlaskConical } from "lucide-react"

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

  // Initialize session and trigger the first assistant reply on mount
  useEffect(() => {
    if (!sessionId || initializedSessionRef.current === sessionId) return

    const sessionStore = useSessionStore.getState()
    const shouldAutoStart = sessionStore.isFreshSession(sessionId)
    sessionStore.setMode(sessionId, "executing")
    sessionStore.setActiveSession(sessionId)

    if (shouldAutoStart && initialMessageOverride === undefined && sessionInfo === undefined) {
      return
    }

    initializedSessionRef.current = sessionId

    if (shouldAutoStart && initialMessage) {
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

      getSocket().send(sessionId, message, "executing")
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
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "d") {
        return
      }
      event.preventDefault()
      window.open(`/debug/${sessionId}`, "_blank", "noopener")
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

  useEffect(() => {
    if (!sessionId) {
      return
    }

    const socket = getSocket()
    const handleChatEnd = (data?: { session_id?: string; status?: string }) => {
      if (!data?.session_id || data.session_id === sessionId) {
        const status = data?.status ?? "completed"
        const succeeded = status === "completed" || status === "paused"
        if (succeeded) {
          finalizeSentDiffs()
          finalizeSentQuotes()
        } else {
          resetDiffStatus()
        }
      }
    }
    const handleSystemError = (data?: { session_id?: string }) => {
      if (!data?.session_id || data.session_id === sessionId) {
        resetDiffStatus()
      }
    }

    socket.on("chat:end", handleChatEnd)
    socket.on("system:error", handleSystemError)
    return () => {
      socket.off("chat:end", handleChatEnd)
      socket.off("system:error", handleSystemError)
    }
  }, [finalizeSentDiffs, finalizeSentQuotes, resetDiffStatus, sessionId])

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

  // 读取工作区 tab 状态和测试会话 ID，用于切换聊天会话
  const activeWorkspaceTab = useSolutionGenerateStore((s) => s.activeWorkspaceTab)
  const solutionTestSessionId = useSolutionGenerateStore((s) => s.solutionTestSessionId)
  const testSessionResetVersion = useSolutionGenerateStore((s) => s.testSessionResetVersion)
  const effectiveChatSessionId =
    activeWorkspaceTab === "test" && solutionTestSessionId ? solutionTestSessionId : sessionId

  // 进入 Solution 测试工作区时，必须把 socket 也订阅到测试会话的 room，
  // 否则后端把 turn:start / turn:patch / turn:end / chat:end 广播到
  // testSessionId 的 room，前端收不到，UI 上看起来"agent 没回复"。
  // 同时把测试会话的详情和 turn 历史载入本地 store，让用户能看到之前
  // 的对话。attachSession 在后端是幂等的（仅 enter_room），重复调用
  // 不会有副作用。离开测试时不去主动 unsubscribe：源会话和测试会话
  // 仍属于当前用户，保留订阅避免来回切换时丢事件；AgentSocket 的
  // connect handler 会重新订阅主会话。
  // 进入 Solution 测试工作区时，必须把 socket 也订阅到测试会话的 room，
  // 否则后端把 turn:start / turn:patch / turn:end / chat:end 广播到
  // testSessionId 的 room，前端收不到，UI 上看起来"agent 没回复"。
  // 同时把测试会话的详情和 turn 历史载入本地 store，让用户能看到之前
  // 的对话。attachSession 在后端是幂等的（仅 enter_room），重复调用
  // 不会有副作用。离开测试时不去主动 unsubscribe：源会话和测试会话
  // 仍属于当前用户，保留订阅避免来回切换时丢事件；AgentSocket 的
  // connect handler 会重新订阅主会话。
  //
  // 注意：test session 跟正常打开一个 Solution 页面完全等价，agent
  // 不知道自己是在 test，所以这里不自动发任何开场白。用户在 solution.yaml
  // / role.yaml 里配的 initial_message 由 SolutionGenerateWorkspace
  // 上层 useEffect 走正常的 fresh-session 逻辑自动发送。
  const testSessionAttachRef = useRef<string | null>(null)
  // 当"用最新数据重新测试"时，testSessionResetVersion 递增，
  // 此 effect 清除 testSessionAttachRef，让下方的 attach effect 重新执行
  const resetVersionRef = useRef(testSessionResetVersion)
  useEffect(() => {
    if (testSessionResetVersion !== resetVersionRef.current) {
      resetVersionRef.current = testSessionResetVersion
      testSessionAttachRef.current = null
    }
  }, [testSessionResetVersion])
  useEffect(() => {
    if (!sessionId) return
    if (activeWorkspaceTab !== "test" || !solutionTestSessionId) return
    if (testSessionAttachRef.current === solutionTestSessionId) return
    testSessionAttachRef.current = solutionTestSessionId

    const testSessionId = solutionTestSessionId
    let cancelled = false
    const loadTestSession = async () => {
      try {
        const [detail, turns] = await Promise.all([
          sessionsApi.getSession(testSessionId).catch(() => null),
          sessionsApi.getSessionTurns(testSessionId).catch(() => []),
        ])
        if (cancelled) return
        if (detail) {
          useSessionStore.getState().upsertSession(detail)
        }
        useChatStore.getState().setTurns(testSessionId, turns)
        getSocket().attachSession(testSessionId)
        // 跟源会话的 auto-start 行为对齐:刚创建的 test session(空 turns
        // 且 solution 配了 initial_message)需要立即把开场白发出去,否则
        // agent 不会主动回复,UI 看起来是"空白的测试对话"。上面源会话的
        // auto-start effect 绑的是编辑器路由的 sessionId,不会触发到这里。
        const sessionStore = useSessionStore.getState()
        const isFresh = sessionStore.isFreshSession(testSessionId)
        const solution = detail?.solution
        const initialMessage = solution?.initial_message
        if (isFresh && initialMessage && turns.length === 0) {
          sessionStore.setMode(testSessionId, "executing")
          sessionStore.setActiveSession(testSessionId)
          getSocket().send(testSessionId, initialMessage, "executing")
        }
      } catch (err) {
        console.error("Failed to attach to solution test session:", err)
      }
    }
    void loadTestSession()

    return () => {
      cancelled = true
    }
  }, [activeWorkspaceTab, sessionId, solutionTestSessionId])

  if (!sessionId) {
    return (
      <div className="studio flex h-screen items-center justify-center bg-[hsl(var(--background))]">
        <div className="text-center">
          <p className="text-lg font-medium mb-4">Missing session parameter</p>
          <button
            type="button"
            onClick={() => setLocation("/chat")}
            className="px-4 py-2 rounded bg-blue-500 text-white hover:bg-blue-600"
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
      <div className="studio flex h-screen flex-col bg-[hsl(var(--background))]">
        <div className="min-h-0 flex-1">
          <TestModeWrapper isTestMode={activeWorkspaceTab === "test" && !!solutionTestSessionId}>
            <CenterPanel
              renderAttachments={renderAttachments}
              onBeforeSend={onBeforeSend}
            />
          </TestModeWrapper>
        </div>
      </div>
    )
  }

  return (
    <div className="studio flex h-screen flex-col bg-[hsl(var(--background))]">
      <GlobalHeader />
      <div className="min-h-0 flex-1">
        <PanelGroup direction="horizontal" className="h-full">
          <Panel defaultSize={18} minSize={14} collapsible>
            <SolutionLeftPanel sessionId={sessionId} />
          </Panel>
          <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring)/0.6)]" />
          <Panel defaultSize={40} minSize={28}>
            <TestModeWrapper isTestMode={activeWorkspaceTab === "test" && !!solutionTestSessionId}>
              <CenterPanel
                renderAttachments={renderAttachments}
                onBeforeSend={onBeforeSend}
                sessionId={effectiveChatSessionId}
              />
            </TestModeWrapper>
          </Panel>
          <PanelResizeHandle className="w-px bg-[hsl(var(--border))] transition-colors duration-150 hover:bg-[hsl(var(--ring)/0.6)]" />
          {!rightPanelCollapsed && (
            <Panel defaultSize={42} minSize={24} collapsible>
                <SolutionGeneratePanel routeSessionId={sessionId} />
              </Panel>
          )}
        </PanelGroup>
      </div>
    </div>
  )
}

/** 测试模式包裹层：在 test 模式下添加紫色发光边框和提示条 */
function TestModeWrapper({ isTestMode, children }: { isTestMode: boolean; children: React.ReactNode }) {
  return (
    <div className="relative h-full">
      {isTestMode && (
        <>
          {/* 测试模式背景水印：低透明度旋转大字，pointer-events-none 不挡交互 */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 z-0 flex items-center justify-center overflow-hidden"
          >
            <span
              className="select-none whitespace-nowrap font-black text-zinc-300/[0.18]"
              style={{
                fontSize: "clamp(40px, 6vw, 72px)",
                transform: "rotate(-12deg)",
                letterSpacing: "0.05em",
              }}
            >
              Solution 测试
            </span>
          </div>
          {/* 测试模式发光边框 */}
          <div className="pointer-events-none absolute -inset-[2px] z-10 rounded-2xl border-2 border-violet-400/50 shadow-[0_0_24px_rgba(139,92,246,0.25),0_0_60px_rgba(139,92,246,0.10)]" />
          {/* 测试模式提示条 */}
          <div className="absolute left-1/2 top-2 z-20 -translate-x-1/2">
            <div className="flex items-center gap-2 rounded-full border border-violet-400/40 bg-violet-500/20 px-4 py-1 text-xs text-violet-300 shadow-[0_0_20px_rgba(139,92,246,0.20)] backdrop-blur-sm">
              <FlaskConical size={12} />
              <span className="font-medium">Solution 测试模式</span>
              <span className="text-violet-400/60">·</span>
              <span className="text-violet-400/80">对话将发送到测试会话</span>
            </div>
          </div>
        </>
      )}
      {children}
    </div>
  )
}


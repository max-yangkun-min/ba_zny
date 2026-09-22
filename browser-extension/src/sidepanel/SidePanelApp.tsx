import { useCallback, useEffect, useRef, useState } from "react"
import { useChatStore, useSessionStore } from "#blade-agent-ui"
import { ChatInput, ChatView, type ChatViewProps } from "#blade-agent-ui/components/chat"
import {
  bindCurrentTab,
  changeBrowserControl,
  createBrowserExtensionSession,
  getCurrentGroupAssistantContext,
  getCurrentPageContext,
  getExtensionState,
  loginToBA,
  nameTaskGroup,
  logoutFromBA,
  sendBrowserExtensionMessage,
  setExtensionServerUrl,
  subscribeExtensionStateChanged,
  type BrowserExtensionSession,
  type BrowserMessageOptions,
  type BrowserPageContext,
  type ExtensionSidePanelState,
  type GroupAssistantContext,
} from "./extension-chat-adapter"

interface SidePanelAppProps {
  initialSessionId?: string | null
}

type MessageContent = Parameters<NonNullable<ChatViewProps["onBeforeSend"]>>[0]
type BrowserSendOptions = BrowserMessageOptions

export function SidePanelApp({ initialSessionId = null }: SidePanelAppProps) {
  const [isControlBusy, setIsControlBusy] = useState(false)
  const [sessionId, setSessionId] = useState<string | null>(initialSessionId)
  const [extensionState, setExtensionState] = useState<ExtensionSidePanelState | null>(null)
  const [currentPage, setCurrentPage] = useState<BrowserPageContext | null>(null)
  const [groupContext, setGroupContext] = useState<GroupAssistantContext | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [isSendingFirstMessage, setIsSendingFirstMessage] = useState(false)
  const [isAuthBusy, setIsAuthBusy] = useState(false)
  const refreshSequence = useRef(0)
  const registerCreatedSession = useSessionStore((state) => state.registerCreatedSession)
  const upsertSession = useSessionStore((state) => state.upsertSession)
  const setActiveSession = useSessionStore((state) => state.setActiveSession)
  const addUserMessage = useChatStore((state) => state.addUserMessage)
  const addErrorMessage = useChatStore((state) => state.addErrorMessage)
  const markFailed = useChatStore((state) => state.markFailed)
  const setStreaming = useChatStore((state) => state.setStreaming)

  const refreshShellState = useCallback(async () => {
    const sequence = ++refreshSequence.current
    const [state, page] = await Promise.all([
      getExtensionState(),
      getCurrentPageContext(),
    ])
    const context = await getCurrentGroupAssistantContext(page)
    if (sequence !== refreshSequence.current) return { state, page, context }
    setExtensionState(state)
    setCurrentPage(page)
    setGroupContext(context)
    if (context?.sessionId) {
      const sessionState = useSessionStore.getState()
      const existingSession = sessionState.sessions.find((item) => item.id === context.sessionId)
      if (!existingSession) {
        upsertSession(sessionFromGroupContext(context))
      }
      if (sessionState.activeSessionId !== context.sessionId) {
        setActiveSession(context.sessionId)
      }
      setSessionId(context.sessionId)
    } else {
      // An unrelated page has no group context. Never retain another page's conversation.
      setSessionId(null)
    }
    return { state, page, context }
  }, [setActiveSession, upsertSession])

  useEffect(() => {
    void refreshShellState().catch((error) => setNotice(error?.message || "加载插件状态失败"))
    const unsubscribe = subscribeExtensionStateChanged(() => {
      void refreshShellState().catch((error) => setNotice(error?.message || "刷新插件状态失败"))
    })
    const timer = window.setInterval(() => {
      void refreshShellState().catch(() => {})
    }, 1500)
    return () => {
      ++refreshSequence.current
      unsubscribe()
      window.clearInterval(timer)
    }
  }, [refreshShellState])

  const sendFirstMessage = useCallback(async (message: MessageContent, options: BrowserSendOptions = {}) => {
    if (isSendingFirstMessage) return false
    if (isEmptyMessageContent(message)) return false
    setIsSendingFirstMessage(true)
    let optimisticSessionId: string | null = null
    try {
      const current = await getCurrentPageContext()
      if (current.tabId !== currentPage?.tabId) throw new Error("网页已切换，请在当前网页重新操作")
      const context = await getCurrentGroupAssistantContext(current)
      if (!context?.groupId || !context.activeTabId) {
        throw new Error("请先在当前网页点击 Blade Agent 图标打开助手")
      }
      const page = {
        tabId: context.activeTabId,
        groupId: context.groupId,
        title: context.title,
        url: context.url,
        domain: context.domain,
      }
      const session = await createBrowserExtensionSession(page, { model: options.model })
      optimisticSessionId = session.id
      registerCreatedSession(session, "executing")
      addUserMessage(session.id, message)
      setStreaming(session.id, true)
      setActiveSession(session.id)
      setSessionId(session.id)
      setExtensionState((state) =>
        state
          ? {
              ...state,
              bindings: {
                ...(state.bindings || {}),
                [String(context.activeTabId)]: session.id,
              },
            }
          : state,
      )
      setGroupContext((current) =>
        current?.groupId === context.groupId ? { ...current, sessionId: session.id } : current,
      )
      await bindCurrentTab(session.id, context.activeTabId)
      const taskText = typeof message === "string" ? message : Array.isArray(message) ? message.map((part) => "text" in part ? part.text : "").join(" ") : ""
      await nameTaskGroup(taskText)
      await sendBrowserExtensionMessage(session.id, message, { model: options.model })
      await refreshShellState()
      setNotice("已连接当前网页")
      return true
    } catch (error) {
      if (optimisticSessionId) {
        setStreaming(optimisticSessionId, false)
        markFailed(optimisticSessionId)
        addErrorMessage(optimisticSessionId, error instanceof Error ? error.message : "发送失败")
      }
      setNotice(error instanceof Error ? error.message : "发送失败")
      return false
    } finally {
      setIsSendingFirstMessage(false)
    }
  }, [
    addErrorMessage,
    addUserMessage,
    isSendingFirstMessage,
    markFailed,
    refreshShellState,
    registerCreatedSession,
    setActiveSession,
    setStreaming,
    currentPage?.tabId,
  ])

  const beforeSend = useCallback(
    async (content: Parameters<NonNullable<ChatViewProps["onBeforeSend"]>>[0]) => {
      const context = await getCurrentGroupAssistantContext(await getCurrentPageContext())
      if (!context?.sessionId || context.sessionId !== sessionId) throw new Error("当前标签已离开此任务，请在所属任务组内继续")
      if (context?.controlPaused) throw new Error("你正在操作网页，请先点击「助手继续」")
      if (sessionId) {
        await bindCurrentTab(sessionId, currentPage?.tabId)
      }
      return content
    },
    [sessionId, currentPage?.tabId],
  )

  const login = useCallback(async () => {
    setIsAuthBusy(true)
    try {
      await loginToBA()
      const restored = await refreshShellState()
      const restoredSessionId = restored.context?.sessionId
      if (
        restoredSessionId &&
        !restored.context?.controlPaused &&
        restored.page.tabId !== undefined &&
        restored.context?.tabIds.includes(restored.page.tabId) &&
        restored.state.bindings?.[String(restored.page.tabId)] !== restoredSessionId
      ) {
        await bindCurrentTab(restoredSessionId, restored.page.tabId)
        setExtensionState((state) =>
          state
            ? {
                ...state,
                bindings: {
                  ...(state.bindings || {}),
                  [String(restored.page.tabId)]: restoredSessionId,
                },
              }
            : state,
        )
        setSessionId(restoredSessionId)
      }
      setSettingsOpen(false)
      setNotice("已登录 Blade Agent")
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "登录失败")
    } finally {
      setIsAuthBusy(false)
    }
  }, [refreshShellState])

  const logout = useCallback(async () => {
    setIsAuthBusy(true)
    try {
      await logoutFromBA()
      setSessionId(null)
      setSettingsOpen(false)
      await refreshShellState()
      setNotice("已退出登录")
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "退出登录失败")
    } finally {
      setIsAuthBusy(false)
    }
  }, [refreshShellState])

  const updateServerUrl = useCallback(
    async (serverUrl: string) => {
      const normalizedServerUrl = serverUrl.trim()
      const currentServerUrl = (extensionState?.serverUrl || "").trim()
      if (normalizedServerUrl === currentServerUrl) {
        setNotice("连接地址未变更")
        return
      }
      await setExtensionServerUrl(normalizedServerUrl)
      setSessionId(null)
      await refreshShellState()
      setNotice("Blade Agent 地址已更新，请重新登录")
    },
    [extensionState?.serverUrl, refreshShellState],
  )

  const continueOnCurrentPage = useCallback(async () => {
    if (!sessionId) return
    try {
      await bindCurrentTab(sessionId, currentPage?.tabId)
      await refreshShellState()
      setNotice("已切换到当前页面继续")
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "切换网页失败")
    }
  }, [refreshShellState, sessionId, currentPage?.tabId])

  const changeControl = async (action: "pauseControl" | "resumeControl" | "endConversation") => {
    setIsControlBusy(true)
    try {
      await changeBrowserControl(action)
      if (action === "endConversation") setSessionId(null)
      await refreshShellState()
    } catch (error) { setNotice(error instanceof Error ? error.message : "操作失败，请重试") }
    finally { setIsControlBusy(false) }
  }

  const bindings = extensionState?.bindings || {}
  const activeGroupContext =
    currentPage?.tabId !== undefined && groupContext?.tabIds.includes(currentPage.tabId) ? groupContext : null
  const boundTabIds = sessionId
    ? Object.entries(bindings)
        .filter(([, boundSessionId]) => boundSessionId === sessionId)
        .map(([tabId]) => Number(tabId))
    : []
  const isCurrentPageBound =
    Boolean(sessionId) &&
    currentPage?.tabId !== undefined &&
    boundTabIds.includes(currentPage.tabId)
  const pendingGroupContext = activeGroupContext && !activeGroupContext.sessionId && !sessionId ? activeGroupContext : null
  const hasTemporaryContext = Boolean(pendingGroupContext)
  const selectedSession = groupContext?.sessionId ? sessionFromGroupContext(groupContext) : null
  const shellTitle =
    groupContext?.taskTitle ||
    selectedSession?.intent ||
    selectedSession?.source_page?.title ||
    currentPage?.title ||
    "浏览器助手"
  const isLoggedIn = Boolean(extensionState?.hasAuth)

  return (
    // Chrome's native side-panel bar (icon + name + pin + close) is the top chrome; we don't repeat
    // it. Our content floats below it as a rounded canvas card — the float comes from a soft shadow
    // on a clean (non-tinted) base, not a gray frame.
    <div className="blade-sidepanel relative flex h-screen min-w-0 flex-col p-2 text-foreground">
      <div className="blade-sidepanel-canvas relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl bg-background">
        {notice && (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b bg-primary/5 px-3 py-1.5 text-[11px] text-foreground">
            <span className="min-w-0 truncate">{notice}</span>
            <button
              type="button"
              className="shrink-0 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={() => setNotice(null)}
            >
              关闭
            </button>
          </div>
        )}
        {isLoggedIn && (
          <PageStatusBar
            currentPage={currentPage}
            shellTitle={shellTitle}
            isCurrentPageBound={isCurrentPageBound}
            hasTemporaryContext={hasTemporaryContext}
            hasSession={Boolean(sessionId)}
            onContinue={() => void continueOnCurrentPage()}
            onOpenSettings={() => setSettingsOpen((v) => !v)}
          />
        )}
        {isLoggedIn && activeGroupContext && (
          <details className="shrink-0 border-b px-3 py-2 text-xs">
            <summary className="cursor-pointer">{activeGroupContext.taskTitle || "浏览器任务"} · {activeGroupContext.tabIds.length} 个标签 · {activeGroupContext.controlPaused ? "你正在操作" : activeGroupContext.sessionId ? "助手可操作" : "等待任务"}</summary>
            <ul className="max-h-40 overflow-auto pt-2">
              {(activeGroupContext.members || []).map((member) => (
                <li key={member.tabId} className="py-1" title={member.url}>{member.title}{member.tabId === currentPage?.tabId ? "（当前页）" : ""}{member.controllable ? "" : "（无法操作）"}</li>
              ))}
            </ul>
          </details>
        )}
        {isLoggedIn && activeGroupContext?.sessionId && (
          <div className="flex shrink-0 items-center gap-2 border-b px-3 py-2 text-xs">
            <span className="min-w-0 flex-1">{activeGroupContext.controlPaused ? "整组已暂停 · 对话已保留" : "助手可操作组内页面"}</span>
            <button type="button" disabled={isControlBusy} className="rounded border px-2 py-1 disabled:opacity-50" onClick={() => void changeControl(activeGroupContext.controlPaused ? "resumeControl" : "pauseControl")}>
              {isControlBusy ? "正在处理…" : activeGroupContext.controlPaused ? "助手继续" : "我来操作"}
            </button>
            <button type="button" disabled={isControlBusy} className="rounded px-2 py-1 text-muted-foreground" onClick={() => void changeControl("endConversation")}>结束会话</button>
          </div>
        )}
        {!isLoggedIn ? (
          <LoginPanel
            serverUrl={extensionState?.serverUrl || ""}
            isBusy={isAuthBusy}
            onLogin={() => void login()}
            onSaveServerUrl={(serverUrl) => void updateServerUrl(serverUrl)}
          />
        ) : pendingGroupContext ? (
          <PendingTabChat
            page={pendingGroupContext}
            isBusy={isSendingFirstMessage}
            onSubmit={sendFirstMessage}
          />
        ) : sessionId && isCurrentPageBound ? (
          <ChatView
            sessionId={sessionId}
            inputLabel="告诉 Blade Agent 在当前页面做什么"
            onBeforeSend={beforeSend}
            onCommand={(commandId) => {
              if (commandId === "stop-control" && sessionId) void changeControl("pauseControl")
            }}
            classNames={{
              root: "blade-sidepanel-chat",
              assistantText: "blade-sidepanel-assistant-text",
              userMessage: "blade-sidepanel-user-message",
              chatInputRoot: "blade-sidepanel-composer",
            }}
          />
        ) : sessionId ? (
          <main className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 bg-muted/15 px-5 text-center text-sm text-muted-foreground">
            <div className="grid max-w-[280px] gap-2 rounded-lg border bg-card px-4 py-4 shadow-sm">
              <div className="text-sm font-semibold text-foreground">
                {boundTabIds.length > 0 ? "这个对话关联的是其他网页" : "当前网页还没有连接到这个对话"}
              </div>
              <div className="text-xs leading-5">为避免操作到错误网页，请确认后再在当前网页继续。</div>
              <button
                type="button"
                className="mt-1 rounded-md bg-primary px-3 py-2 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90"
                onClick={() => void continueOnCurrentPage()}
              >
                在当前网页继续
              </button>
            </div>
          </main>
        ) : (
          <main className="flex min-h-0 flex-1 flex-col items-center justify-center bg-muted/15 px-5 text-center text-sm text-muted-foreground">
            <div className="grid max-w-[260px] gap-2 rounded-lg border bg-card px-4 py-4 shadow-sm">
              <div className="text-sm font-semibold text-foreground">打开当前网页助手</div>
              <div className="text-xs leading-5">
                点击浏览器工具栏里的 Blade Agent 图标后，这里会接入当前网页。
              </div>
            </div>
          </main>
        )}
        {settingsOpen && isLoggedIn && (
          <SettingsPanel
            state={extensionState}
            isBusy={isAuthBusy}
            onLogin={() => void login()}
            onLogout={() => void logout()}
            onClose={() => setSettingsOpen(false)}
            onSaveServerUrl={(serverUrl) => void updateServerUrl(serverUrl)}
          />
        )}
      </div>
    </div>
  )
}

type IconName = "history" | "plus" | "settings" | "loading" | "pin" | "close"

function IconButton({
  id,
  icon,
  "aria-label": ariaLabel,
  disabled = false,
  active = false,
  compact = false,
  onClick,
}: {
  id: string
  icon: IconName
  "aria-label": string
  disabled?: boolean
  active?: boolean
  compact?: boolean
  onClick: () => void
}) {
  return (
    <button
      id={id}
      type="button"
      aria-label={ariaLabel}
      title={ariaLabel}
      aria-pressed={active}
      disabled={disabled}
      className={`inline-flex ${compact ? "h-7 w-7" : "h-8 w-8"} items-center justify-center rounded-lg border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40 ${
        active
          ? "border-primary/30 bg-primary/10 text-primary"
          : "border-transparent text-muted-foreground hover:border-border hover:bg-muted hover:text-foreground"
      }`}
      onClick={onClick}
    >
      <Icon name={icon} />
    </button>
  )
}

function Icon({ name }: { name: IconName }) {
  if (name === "pin") {
    return (
      <svg viewBox="0 0 24 24" className="h-[15px] w-[15px]" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 17v5" />
        <path d="M9 10.8a2 2 0 0 1-1.1 1.8l-1.8.9A2 2 0 0 0 5 15.2V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.8a2 2 0 0 0-1.1-1.7l-1.8-.9A2 2 0 0 1 15 10.8V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
      </svg>
    )
  }
  if (name === "close") {
    return (
      <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M18 6 6 18" />
        <path d="m6 6 12 12" />
      </svg>
    )
  }
  if (name === "history") {
    return (
      <svg
        viewBox="0 0 24 24"
        className="h-4 w-4"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        aria-hidden="true"
      >
        <path d="M3 12a9 9 0 1 0 3-6.7" />
        <path d="M3 3v6h6" />
        <path d="M12 7v5l3 2" />
      </svg>
    )
  }
  if (name === "settings") {
    return (
      <svg
        viewBox="0 0 24 24"
        className="h-4 w-4"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        aria-hidden="true"
      >
        <path d="M12 15.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z" />
        <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1A2 2 0 1 1 4.2 17l.1-.1A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.6-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9L4.2 7A2 2 0 1 1 7 4.2l.1.1A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.6V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1A2 2 0 1 1 19.8 7l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.1a2 2 0 1 1 0 4H21a1.7 1.7 0 0 0-1.6 1Z" />
      </svg>
    )
  }
  return (
    <svg
      viewBox="0 0 24 24"
      className={`h-4 w-4 ${name === "loading" ? "animate-spin" : ""}`}
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      aria-hidden="true"
    >
      <path d={name === "loading" ? "M21 12a9 9 0 1 1-6.2-8.6" : "M12 5v14M5 12h14"} />
    </svg>
  )
}

function PageStatusBar({
  currentPage,
  shellTitle,
  isCurrentPageBound,
  hasTemporaryContext,
  hasSession,
  onContinue,
  onOpenSettings,
}: {
  currentPage: BrowserPageContext | null
  shellTitle: string
  isCurrentPageBound: boolean
  hasTemporaryContext: boolean
  hasSession: boolean
  onContinue: () => void
  onOpenSettings: () => void
}) {
  const title = shellTitle || currentPage?.title || currentPage?.domain || "当前页面"
  const domain = currentPage?.domain || "Blade Agent 浏览器助手"
  const connected = isCurrentPageBound || hasTemporaryContext
  const status = connected
    ? "已连接当前网页"
    : hasSession
      ? "当前网页未连接这个对话"
      : "请点击 Blade Agent 图标连接当前网页"
  return (
    <div className="shrink-0 border-b p-1.5">
      <div className="flex items-center gap-2 rounded-lg border bg-muted/30 px-2 py-1">
        <span className="relative flex h-1.5 w-1.5 shrink-0">
          {connected && (
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500/60" />
          )}
          <span
            className={`relative inline-flex h-1.5 w-1.5 rounded-full ${connected ? "bg-emerald-500" : "bg-muted-foreground"}`}
          />
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[12px] font-semibold text-foreground" title={title}>
            {title}
          </div>
          <div className="truncate text-[10.5px] text-muted-foreground" title={domain}>
            {status} · {domain}
          </div>
        </div>
        {hasSession && !isCurrentPageBound && (
          <button
            type="button"
            className="shrink-0 rounded-md border bg-background px-2 py-0.5 text-[11px] font-medium transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onContinue}
          >
            继续
          </button>
        )}
        <IconButton
          id="settings-button"
          aria-label="设置"
          icon="settings"
          compact
          onClick={onOpenSettings}
        />
      </div>
    </div>
  )
}

function PendingTabChat({
  page,
  isBusy,
  onSubmit,
}: {
  page: GroupAssistantContext
  isBusy: boolean
  onSubmit: (message: MessageContent, options?: BrowserSendOptions) => Promise<boolean>
}) {
  const label = page.domain || page.title || "当前网页"
  return (
    <main className="blade-sidepanel-chat flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-5 text-center text-muted-foreground">
        <div className="text-[13px]">让 Blade Agent 帮你处理这个页面</div>
        <div className="mt-1 max-w-[240px] truncate text-[11px]" title={label}>
          {label}
        </div>
      </div>
      <ChatInput
        onSend={onSubmit}
        onStop={() => undefined}
        isStreaming={isBusy}
        isStopping={false}
        mode="executing"
        inputLabel="告诉 Blade Agent 在当前页面做什么"
        className="blade-sidepanel-composer border-t"
      />
    </main>
  )
}

function isEmptyMessageContent(message: MessageContent): boolean {
  if (typeof message === "string") return !message.trim()
  return !message.some((part) => part.type !== "text" || part.text.trim())
}

function sessionFromGroupContext(context: GroupAssistantContext): BrowserExtensionSession {
  const now = new Date().toISOString()
  return {
    id: context.sessionId || "",
    intent: context.title ? `浏览器助手：${context.title}` : "浏览器助手",
    status: "created",
    created_at: context.openedAt || now,
    updated_at: now,
    source_page: {
      title: context.title || "",
      url: context.url || "",
      domain: context.domain || "",
      tab_id: context.activeTabId,
    },
  }
}

function LoginPanel({
  serverUrl,
  isBusy,
  onLogin,
  onSaveServerUrl,
}: {
  serverUrl: string
  isBusy: boolean
  onLogin: () => void
  onSaveServerUrl: (serverUrl: string) => void
}) {
  return (
    <main className="flex min-h-0 flex-1 flex-col justify-center bg-muted/15 px-5">
      <div className="grid gap-4 rounded-lg border bg-card p-4 shadow-sm">
        <div>
          <div className="mb-2 text-xs font-semibold">连接地址</div>
          <ServerUrlForm initialServerUrl={serverUrl} onSave={onSaveServerUrl} />
        </div>
        <div className="border-t pt-4">
          <div className="text-sm font-semibold">继续使用浏览器助手</div>
          <div className="mt-1 text-xs leading-5 text-muted-foreground">
            登录 Blade Agent 后，可以回到当前网页的对话并继续处理任务。
          </div>
          <button
            id="login-button"
            type="button"
            disabled={isBusy}
            className="mt-4 w-full rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            onClick={onLogin}
          >
            {isBusy ? "登录中..." : "登录 Blade Agent"}
          </button>
        </div>
      </div>
    </main>
  )
}

function SettingsPanel({
  state,
  isBusy,
  onLogin,
  onLogout,
  onClose,
  onSaveServerUrl,
}: {
  state: ExtensionSidePanelState | null
  isBusy: boolean
  onLogin: () => void
  onLogout: () => void
  onClose: () => void
  onSaveServerUrl: (serverUrl: string) => void
}) {
  return (
    <div className="blade-settings-layer absolute inset-0 z-20 flex flex-col bg-background/55">
      <button
        type="button"
        aria-label="关闭设置"
        className="min-h-0 flex-1 cursor-default"
        onClick={onClose}
      />
      <aside
        aria-label="设置"
        className="blade-settings-panel grid gap-3 border-t bg-card p-3 text-xs shadow-lg"
      >
        <div className="flex items-center justify-between gap-2">
          <div>
            <div className="text-sm font-semibold">设置</div>
            <div className="text-[11px] text-muted-foreground">账号、连接地址和当前网页权限</div>
          </div>
          <button
            type="button"
            className="rounded-md border bg-background px-2 py-1 text-[11px] transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={onClose}
          >
            关闭
          </button>
        </div>
        <div className="grid gap-2 rounded-lg border bg-background px-3 py-2.5">
          <div className="font-semibold">账号</div>
          <div className="min-w-0 rounded-md bg-muted/45 px-2.5 py-2">
            <div className="truncate text-foreground">{userLabel(state?.authUser) || "未登录"}</div>
            <div className="mt-0.5 text-[11px] text-muted-foreground">
              {state?.hasAuth ? "已登录 Blade Agent" : "登录后回到当前网页对话"}
            </div>
          </div>
          <div className="flex gap-2">
            {state?.hasAuth ? (
              <button
                type="button"
                className="rounded-md border bg-background px-2.5 py-1.5 transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                disabled={isBusy}
                onClick={onLogout}
              >
                退出登录
              </button>
            ) : (
              <button
                type="button"
                className="rounded-md bg-primary px-2.5 py-1.5 text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                disabled={isBusy}
                onClick={onLogin}
              >
                登录 Blade Agent
              </button>
            )}
          </div>
        </div>
        <div className="grid gap-2 rounded-lg border bg-background px-3 py-2.5">
          <div className="font-semibold">连接地址</div>
          <ServerUrlForm initialServerUrl={state?.serverUrl || ""} onSave={onSaveServerUrl} />
        </div>
      </aside>
    </div>
  )
}

function ServerUrlForm({
  initialServerUrl,
  onSave,
}: {
  initialServerUrl: string
  onSave: (serverUrl: string) => void
}) {
  const [value, setValue] = useState(initialServerUrl)

  useEffect(() => {
    setValue(initialServerUrl)
  }, [initialServerUrl])

  return (
    <form
      className="grid gap-1.5"
      onSubmit={(event) => {
        event.preventDefault()
        onSave(value.trim())
      }}
    >
      <label className="text-xs font-medium text-muted-foreground" htmlFor="server-url-input">
        Blade Agent 地址
      </label>
      <div className="flex gap-2">
        <input
          id="server-url-input"
          className="min-w-0 flex-1 rounded-md border bg-background px-2 py-1.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
          value={value}
          onChange={(event) => setValue(event.currentTarget.value)}
        />
        <button
          type="submit"
          className="shrink-0 rounded-md border bg-background px-2.5 py-1.5 text-xs transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          保存
        </button>
      </div>
    </form>
  )
}

function userLabel(user: unknown): string {
  if (!user || typeof user !== "object") return ""
  const record = user as Record<string, unknown>
  return String(record.display_name || record.username || record.email || record.id || "")
}

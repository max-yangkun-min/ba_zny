import { Bot, LoaderCircle, Maximize2, MessageSquare, RotateCcw, X } from "lucide-react"
import {
  apiFetchText,
  cn,
  fetchSessionDetail,
  getSocket,
  sendSessionMessage,
  sessionRegistry,
  sessionsApi,
  type MessageContent,
  type SessionDetail,
  withSession,
} from "@/agent"
import { ChatView } from "@/agent/chat-host/ChatView"
import { Popover, PopoverAnchor, PopoverContent } from "@blade-hq/ui/composites/popover"
import { useQueries, useQueryClient } from "@tanstack/react-query"
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"

type FloatingAgentChatContext = {
  sessionId: string
}

export type FloatingAgentChatFileWatch = {
  /** 相对会话工作区的路径。 */
  path: string
  enabled?: boolean
  onChange: (content: string, context: FloatingAgentChatContext) => void | Promise<void>
  onError?: (error: unknown, context: FloatingAgentChatContext) => void
}

export type FloatingAgentChatTriggerState = {
  open: boolean
  loading: boolean
  sessionId: string | null
  error: string | null
  toggle: () => void
  openChat: () => void
  closeChat: () => void
}

export interface FloatingAgentChatProps {
  sessionId?: string | null
  sessionKey?: string
  solutionId?: string
  bizRoleId?: string | null
  intent: string
  title?: string
  initialPrompt?: MessageContent | ((context: FloatingAgentChatContext) => MessageContent | Promise<MessageContent>)
  initialPromptKey?: string
  defaultOpen?: boolean
  createOn?: "open" | "mount"
  showResetButton?: boolean
  triggerLabel?: ReactNode
  className?: string
  panelClassName?: string
  renderTrigger?: (state: FloatingAgentChatTriggerState) => ReactNode
  renderAttachments?: () => ReactNode
  onBeforeSend?: (content: MessageContent) => MessageContent
  onOpenChange?: (open: boolean) => void
  onSessionReady?: (context: FloatingAgentChatContext) => void | Promise<void>
  onSessionCreated?: (context: FloatingAgentChatContext) => void | Promise<void>
  onBeforeInitialPrompt?: (
    prompt: MessageContent,
    context: FloatingAgentChatContext,
  ) => MessageContent | null | Promise<MessageContent | null>
  onInitialPromptSent?: (context: FloatingAgentChatContext) => void | Promise<void>
  watchFiles?: FloatingAgentChatFileWatch[]
}

const PROMPT_STORAGE_PREFIX = "blade:floating-agent-chat:initial-prompt:"

export function FloatingAgentChat({
  sessionId,
  sessionKey,
  solutionId,
  bizRoleId,
  intent,
  title = "AI 助手",
  initialPrompt,
  initialPromptKey,
  defaultOpen = false,
  createOn = "open",
  showResetButton = true,
  triggerLabel,
  className,
  panelClassName,
  renderTrigger,
  renderAttachments,
  onBeforeSend,
  onOpenChange,
  onSessionReady,
  onSessionCreated,
  onBeforeInitialPrompt,
  onInitialPromptSent,
  watchFiles = [],
}: FloatingAgentChatProps) {
  const [open, setOpen] = useState(defaultOpen)
  const [resolvedSessionId, setResolvedSessionId] = useState<string | null>(sessionId ?? null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const readySessionRef = useRef<string | null>(null)
  const loadedSessionRef = useRef<string | null>(null)
  const ensuringSessionRef = useRef<Promise<string | null> | null>(null)
  const initialPromptSentRef = useRef<string | null>(null)
  const latestFileContentRef = useRef<Record<string, string>>({})

  const setOpenState = useCallback((nextOpen: boolean) => {
    setOpen(nextOpen)
    onOpenChange?.(nextOpen)
  }, [onOpenChange])

  const loadSession = useCallback(async (nextSessionId: string) => {
    // 详情写进会话缓存；历史由下面渲染的 ChatView 持有会话时自己加载。
    const detail = await fetchSessionDetail(nextSessionId)
    getSocket().watchSessionStatus(nextSessionId)
    loadedSessionRef.current = nextSessionId
    return detail
  }, [])

  const createSession = useCallback(async () => {
    const created = await sessionsApi.createSessionWithRequest({
      intent,
      solution_id: solutionId,
      biz_role_id: bizRoleId ?? null,
    })
    await onSessionCreated?.({ sessionId: created.session_id })
    return created.session_id
  }, [bizRoleId, intent, onSessionCreated, solutionId])

  const ensureSession = useCallback(async () => {
    if (ensuringSessionRef.current) return ensuringSessionRef.current

    const run = async () => {
      setLoading(true)
      setError(null)
      let nextSessionId = sessionId || resolvedSessionId || null
      let detail: SessionDetail | null = null
      if (nextSessionId) {
        if (loadedSessionRef.current === nextSessionId) {
          detail = null
        } else {
          try {
            detail = await loadSession(nextSessionId)
          } catch {
            nextSessionId = null
          }
        }
      }
      if (!nextSessionId) {
        nextSessionId = await createSession()
        detail = await loadSession(nextSessionId)
      }
      const ensuredSessionId = nextSessionId
      setResolvedSessionId(ensuredSessionId)
      if (readySessionRef.current !== ensuredSessionId) {
        readySessionRef.current = ensuredSessionId
        await onSessionReady?.({ sessionId: ensuredSessionId })
      }
      return detail?.id ?? ensuredSessionId
    }

    ensuringSessionRef.current = run()
      .catch((caught) => {
        const message = caught instanceof Error ? caught.message : "助手会话创建失败"
        setError(message)
        return null
      })
      .finally(() => {
        setLoading(false)
        ensuringSessionRef.current = null
      })
    return ensuringSessionRef.current
  }, [createSession, loadSession, onSessionReady, resolvedSessionId, sessionId])

  useEffect(() => {
    if (sessionId) {
      setResolvedSessionId(sessionId)
      loadedSessionRef.current = null
    }
  }, [sessionId])

  useEffect(() => {
    if (createOn === "mount" || defaultOpen) {
      void ensureSession()
    }
  }, [createOn, defaultOpen, ensureSession])

  useEffect(() => {
    if (!open) return
    void ensureSession()
  }, [ensureSession, open])

  useEffect(() => {
    if (!open || !resolvedSessionId || !initialPrompt) return
    const promptBaseKey = initialPromptKey ?? sessionKey ?? "default"
    const promptKey = `${PROMPT_STORAGE_PREFIX}${promptBaseKey}:${resolvedSessionId}`
    if (initialPromptSentRef.current === promptKey) return
    if (window.sessionStorage.getItem(promptKey)) return
    initialPromptSentRef.current = promptKey

    const sendInitialPrompt = async () => {
      // 会话里已经有发言就不再发初始提示词。历史在会话实例就绪后才可用，所以等它就绪再判断。
      const hasTurns = await withSession(resolvedSessionId, async (session) => session.getState().turns.length > 0)
      if (hasTurns) return
      window.sessionStorage.setItem(promptKey, "1")
      const context = { sessionId: resolvedSessionId }
      const rawPrompt =
        typeof initialPrompt === "function"
          ? await initialPrompt(context)
          : initialPrompt
      const prompt = onBeforeInitialPrompt
        ? await onBeforeInitialPrompt(rawPrompt, context)
        : rawPrompt
      if (prompt == null) return
      void sendSessionMessage(resolvedSessionId, prompt)
      await onInitialPromptSent?.(context)
    }

    void sendInitialPrompt().catch((caught) => {
      setError(caught instanceof Error ? caught.message : "初始提示词发送失败")
    })
  }, [
    initialPrompt,
    initialPromptKey,
    onBeforeInitialPrompt,
    onInitialPromptSent,
    open,
    resolvedSessionId,
    sessionKey,
  ])

  // 被监听的会话文件：挂载时读一次，之后只在工作区变化推送（workspace 事件）提到这个文件、
  // 或没说清变了哪些文件时重读；内容变化才回调 onChange，单次失败交给 onError。
  const queryClient = useQueryClient()
  useQueries({
    queries: watchFiles.map((watcher) => ({
      queryKey: watchFileQueryKey(resolvedSessionId, watcher.path),
      enabled: Boolean(resolvedSessionId) && watcher.enabled !== false,
      staleTime: Number.POSITIVE_INFINITY,
      refetchOnWindowFocus: false,
      gcTime: 0,
      retry: false,
      queryFn: async () => {
        const sessionId = resolvedSessionId as string
        const context = { sessionId }
        try {
          const content = await apiFetchText(
            `/api/sessions/${sessionId}/files/${encodeURIComponent(watcher.path)}`,
          )
          const key = `${sessionId}:${watcher.path}`
          if (latestFileContentRef.current[key] === content) return content
          latestFileContentRef.current[key] = content
          await watcher.onChange(content, context)
          return content
        } catch (caught) {
          watcher.onError?.(caught, context)
          return null
        }
      },
    })),
  })
  const watchedPaths = watchFiles.map((watcher) => watcher.path).join("\n")
  // 有监听文件时一直持有会话：面板收起（对话视图卸载）期间智能体仍可能在改这些文件，
  // 持有才能继续收到工作区变化推送。
  useEffect(() => {
    if (!resolvedSessionId || !watchedPaths) return
    return sessionRegistry.acquire(resolvedSessionId)
  }, [resolvedSessionId, watchedPaths])
  useEffect(() => {
    if (!resolvedSessionId || !watchedPaths) return
    const paths = watchedPaths.split("\n")
    const handleWorkspaceFilesChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: string; filePath?: string }>).detail
      if (detail?.sessionId !== resolvedSessionId) return
      for (const path of paths) {
        if (detail.filePath && !isSameWorkspacePath(detail.filePath, path)) continue
        void queryClient.invalidateQueries({ queryKey: watchFileQueryKey(resolvedSessionId, path) })
      }
    }
    window.addEventListener("blade:workspace-files-changed", handleWorkspaceFilesChanged)
    return () => window.removeEventListener("blade:workspace-files-changed", handleWorkspaceFilesChanged)
  }, [queryClient, resolvedSessionId, watchedPaths])

  const triggerState = useMemo<FloatingAgentChatTriggerState>(() => ({
    open,
    loading,
    sessionId: resolvedSessionId,
    error,
    toggle: () => setOpenState(!open),
    openChat: () => setOpenState(true),
    closeChat: () => setOpenState(false),
  }), [error, loading, open, resolvedSessionId, setOpenState])

  const openFullChat = useCallback(async () => {
    const nextSessionId = resolvedSessionId ?? await ensureSession()
    if (!nextSessionId) return
    window.open(`/chat/${encodeURIComponent(nextSessionId)}`, "_blank")
  }, [ensureSession, resolvedSessionId])

  const resetSession = useCallback(async () => {
    if (ensuringSessionRef.current) return
    readySessionRef.current = null
    loadedSessionRef.current = null
    initialPromptSentRef.current = null
    latestFileContentRef.current = {}
    setResolvedSessionId(null)
    setError(null)
    setLoading(true)
    try {
      const nextSessionId = await createSession()
      await loadSession(nextSessionId)
      setResolvedSessionId(nextSessionId)
      readySessionRef.current = nextSessionId
      await onSessionReady?.({ sessionId: nextSessionId })
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "助手会话创建失败")
    } finally {
      setLoading(false)
    }
  }, [createSession, loadSession, onSessionReady])

  return (
    <Popover open={open}>
      <div className={cn("fixed bottom-4 right-4 z-40", className)}>
        {/* 面板锚点：容器底边往上 56px、右对齐，与原来 absolute bottom-14 right-0 的位置一致 */}
        <PopoverAnchor asChild>
          <div aria-hidden="true" className="pointer-events-none absolute bottom-14 right-0 h-0 w-0" />
        </PopoverAnchor>
        {renderTrigger ? (
          renderTrigger(triggerState)
        ) : (
          <button
            type="button"
            className="flex h-11 items-center gap-2 rounded-full border border-border bg-card px-4 text-sm font-medium shadow-[var(--swf-shadow-overlay)] transition-colors hover:bg-accent"
            onClick={() => setOpenState(!open)}
          >
            {loading ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <MessageSquare className="h-4 w-4" />}
            {triggerLabel ?? title}
          </button>
        )}
        {/* 常驻浮动面板：只由触发器和关闭按钮开合，点面板外、按 Esc 都不关闭，打开时也不抢焦点。 */}
        <PopoverContent
          asChild
          side="top"
          align="end"
          sideOffset={0}
          avoidCollisions={false}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onInteractOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => event.preventDefault()}
          className={cn(
            "flex h-[min(72vh,640px)] w-[420px] max-w-[calc(100vw-32px)] flex-col gap-0 rounded-xl border border-border bg-card p-3 text-base text-foreground shadow-[var(--swf-shadow-overlay)] ring-0",
            panelClassName,
          )}
        >
          <section>
            <div className="flex items-center justify-between border-b border-border pb-2">
              <span className="flex items-center gap-2 text-sm font-medium">
                <Bot className="h-4 w-4" />
                {title}
              </span>
              <div className="flex items-center gap-1">
                {showResetButton ? (
                  <button
                    type="button"
                    className="inline-flex h-7 w-7 items-center justify-center rounded border border-border hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                    onClick={() => void resetSession()}
                    disabled={loading}
                    aria-label="重置会话"
                    title="重置会话"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                  </button>
                ) : null}
                <button
                  type="button"
                  className="inline-flex h-7 w-7 items-center justify-center rounded border border-border hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                  onClick={openFullChat}
                  disabled={loading && !resolvedSessionId}
                  aria-label="打开完整会话"
                  title="打开完整会话"
                >
                  <Maximize2 className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  className="inline-flex h-7 w-7 items-center justify-center rounded border border-border hover:bg-muted"
                  onClick={() => setOpenState(false)}
                  aria-label="关闭助手"
                  title="关闭"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
            <div className="mt-2 flex min-h-0 flex-1 flex-col overflow-hidden">
              {error ? (
                <div className="rounded-lg border border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger-soft))] p-3 text-xs text-[hsl(var(--swf-danger))]">
                  {error}
                </div>
              ) : loading || !resolvedSessionId ? (
                <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
                  <LoaderCircle className="h-4 w-4 animate-spin" />
                  正在准备助手...
                </div>
              ) : (
                <ChatView
                  sessionId={resolvedSessionId}
                  renderAttachments={renderAttachments}
                  onBeforeSend={onBeforeSend}
                />
              )}
            </div>
          </section>
        </PopoverContent>
      </div>
    </Popover>
  )
}

function watchFileQueryKey(sessionId: string | null, path: string) {
  return ["floating-agent-chat", "watch-file", sessionId, path] as const
}

/** 推送里的路径与监听路径是否指同一个文件（都相对工作区，容忍前导 `./`）。 */
function isSameWorkspacePath(changedPath: string, watchedPath: string) {
  const normalize = (value: string) => value.replace(/^\.\//, "").replace(/^\/+/, "")
  const changed = normalize(changedPath)
  const watched = normalize(watchedPath)
  return changed === watched || changed.endsWith(`/${watched}`)
}

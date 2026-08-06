import { Bot, LoaderCircle, Maximize2, MessageSquare, RotateCcw, X } from "lucide-react"
import {
  apiFetchText,
  cn,
  getSocket,
  sessionsApi,
  type MessageContent,
  type SessionDetail,
  useChatStore,
  useSessionStore,
} from "@/agent"
import { ChatView } from "@/agent/components/chat"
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
  path: string
  enabled?: boolean
  intervalMs?: number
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
    const detail = await sessionsApi.getSession(nextSessionId)
    useSessionStore.getState().upsertSession(detail)
    const turns = await sessionsApi.getSessionTurns(nextSessionId)
    useChatStore.getState().setTurns(nextSessionId, turns)
    getSocket().attachSession(nextSessionId)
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
    const turns = useChatStore.getState().turns[resolvedSessionId] ?? []
    if (turns.length > 0) return
    initialPromptSentRef.current = promptKey
    window.sessionStorage.setItem(promptKey, "1")

    const sendInitialPrompt = async () => {
      const context = { sessionId: resolvedSessionId }
      const rawPrompt =
        typeof initialPrompt === "function"
          ? await initialPrompt(context)
          : initialPrompt
      const prompt = onBeforeInitialPrompt
        ? await onBeforeInitialPrompt(rawPrompt, context)
        : rawPrompt
      if (prompt == null) return
      getSocket().send(resolvedSessionId, prompt)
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

  useEffect(() => {
    if (!resolvedSessionId || watchFiles.length === 0) return
    const timers: number[] = []
    const context = { sessionId: resolvedSessionId }

    for (const watcher of watchFiles) {
      if (watcher.enabled === false) continue
      const run = async () => {
        try {
          const content = await apiFetchText(
            `/api/sessions/${resolvedSessionId}/files/${encodeURIComponent(watcher.path)}`,
          )
          const key = `${resolvedSessionId}:${watcher.path}`
          if (latestFileContentRef.current[key] === content) return
          latestFileContentRef.current[key] = content
          await watcher.onChange(content, context)
        } catch (caught) {
          watcher.onError?.(caught, context)
        }
      }
      void run()
      timers.push(window.setInterval(run, watcher.intervalMs ?? 3000))
    }

    return () => {
      for (const timer of timers) {
        window.clearInterval(timer)
      }
    }
  }, [resolvedSessionId, watchFiles])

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
    <div className={cn("fixed bottom-4 right-4 z-40", className)}>
      {renderTrigger ? (
        renderTrigger(triggerState)
      ) : (
        <button
          type="button"
          className="flex h-11 items-center gap-2 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4 text-sm font-medium shadow-[var(--swf-shadow-overlay)] transition-colors hover:bg-[hsl(var(--accent))]"
          onClick={() => setOpenState(!open)}
        >
          {loading ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <MessageSquare className="h-4 w-4" />}
          {triggerLabel ?? title}
        </button>
      )}
      {open ? (
        <section
          className={cn(
            "absolute bottom-14 right-0 flex h-[min(72vh,640px)] w-[420px] max-w-[calc(100vw-32px)] flex-col rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3 shadow-[var(--swf-shadow-overlay)]",
            panelClassName,
          )}
        >
          <div className="flex items-center justify-between border-b border-[hsl(var(--border))] pb-2">
            <span className="flex items-center gap-2 text-sm font-medium">
              <Bot className="h-4 w-4" />
              {title}
            </span>
            <div className="flex items-center gap-1">
              {showResetButton ? (
                <button
                  type="button"
                  className="inline-flex h-7 w-7 items-center justify-center rounded border border-[hsl(var(--border))] hover:bg-[hsl(var(--muted))] disabled:cursor-not-allowed disabled:opacity-50"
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
                className="inline-flex h-7 w-7 items-center justify-center rounded border border-[hsl(var(--border))] hover:bg-[hsl(var(--muted))] disabled:cursor-not-allowed disabled:opacity-50"
                onClick={openFullChat}
                disabled={loading && !resolvedSessionId}
                aria-label="打开完整会话"
                title="打开完整会话"
              >
                <Maximize2 className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                className="inline-flex h-7 w-7 items-center justify-center rounded border border-[hsl(var(--border))] hover:bg-[hsl(var(--muted))]"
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
              <div className="flex h-full items-center justify-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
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
      ) : null}
    </div>
  )
}

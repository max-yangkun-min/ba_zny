import {
  buildHtmlElementSelectionContext,
  getAuthedUrl,
  getSocket,
  sessionsApi,
  type MessageContent,
  useChatStore,
  useSessionStore,
  useUiBridgeStore,
} from "@/agent"
import { useQuery } from "@tanstack/react-query"
import {
  ExternalLink,
  Crosshair,
  Loader2,
  Maximize2,
  MonitorOff,
  Monitor,
  Play,
  RefreshCw,
  Smartphone,
  Home,
  X,
} from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import {
  prependProjectContextToMessage,
  type ProjectMessageContext,
} from "@/lib/project-message-context"

interface AppDevPreviewPanelProps {
  sessionId: string
  projectContext?: ProjectMessageContext | null
}

export const PREVIEW_START_MESSAGE = "启动预览服务"
const PREVIEW_BLOCKING_STATUSES = new Set(["running", "waiting_for_input"])

type PreviewMessageSender = (
  sessionId: string,
  message: MessageContent,
  mode: string,
) => void

export function buildPreviewStartMessage(
  projectContext: ProjectMessageContext | null | undefined,
  isFirstSend: boolean,
) {
  if (!projectContext || !isFirstSend) {
    return PREVIEW_START_MESSAGE
  }
  return prependProjectContextToMessage(
    PREVIEW_START_MESSAGE,
    projectContext,
    projectContext.id?.toString(),
  )
}

export function requestPreviewStart(
  sessionId: string,
  send: PreviewMessageSender,
  projectContext?: ProjectMessageContext | null,
  isFirstSend = false,
) {
  send(
    sessionId,
    buildPreviewStartMessage(projectContext, isFirstSend),
    "executing",
  )
}

export function canRequestPreviewStart(
  session: { status: string; viewer_role?: "owner" | "viewer" } | null | undefined,
  liveStatus?: string,
  liveViewerRole?: "owner" | "viewer",
) {
  return Boolean(
    session &&
    session.viewer_role !== "viewer" &&
    liveViewerRole !== "viewer" &&
    !PREVIEW_BLOCKING_STATUSES.has(session.status) &&
    (!liveStatus || !PREVIEW_BLOCKING_STATUSES.has(liveStatus)),
  )
}

function buildRequestId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  return `page-select-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function isBladeBridgeMessage(value: unknown): value is {
  __bladeBridge: true
  direction?: string
  action: string
  payload?: Record<string, unknown>
} {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { __bladeBridge?: unknown }).__bladeBridge === true &&
    typeof (value as { action?: unknown }).action === "string"
  )
}

function buildPreviewProxyUrl(sessionId: string, targetUrl: string) {
  const url = new URL(targetUrl)
  const path = url.pathname.split("/").map((segment) => encodeURIComponent(segment)).join("/")
  const query = url.searchParams.toString()
  const proxyPath = `/api/sessions/${sessionId}/preview-proxy/${url.port}${path || "/"}`
  return `${getAuthedUrl(query ? `${proxyPath}?${query}` : proxyPath)}${url.hash}`
}

function resolvePreviewUrl(url: string): string {
  return url.replace("{HOST}", window.location.hostname || "localhost")
}

function previewPath(url: string): string {
  const parsed = new URL(url)
  return `${parsed.pathname}${parsed.search}`
}

export function shouldFallbackToPreviewProxy({
  reachable,
  browserReachable,
  iframeLoaded,
  requiresProxy,
  selectionBridgeReady,
  useProxyPreview,
}: {
  reachable: boolean
  browserReachable: boolean | undefined
  iframeLoaded: boolean
  requiresProxy: boolean
  selectionBridgeReady: boolean
  useProxyPreview: boolean
}): boolean {
  return (
    reachable
    && !selectionBridgeReady
    && !useProxyPreview
    && (requiresProxy || browserReachable === false || !iframeLoaded)
  )
}

async function probePreviewFromBrowser(url: string, signal: AbortSignal): Promise<boolean> {
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (signal.aborted) controller.abort()
  else signal.addEventListener("abort", abort, { once: true })
  const timeout = window.setTimeout(abort, 3_000)

  try {
    await fetch(url, {
      method: "GET",
      mode: "no-cors",
      credentials: "omit",
      cache: "no-store",
      signal: controller.signal,
    })
    return true
  } catch {
    return false
  } finally {
    window.clearTimeout(timeout)
    signal.removeEventListener("abort", abort)
  }
}

export function AppDevPreviewPanel({
  sessionId,
  projectContext,
}: AppDevPreviewPanelProps) {
  const isStreaming = useChatStore((state) => state.isStreaming[sessionId] ?? false)
  const liveSession = useSessionStore(
    (state) => state.sessions.find((item) => item.id === sessionId),
  )
  const [requestedSessionId, setRequestedSessionId] = useState<string | null>(null)
  const [pendingRequestSessionId, setPendingRequestSessionId] = useState<string | null>(null)
  const startRequested = requestedSessionId === sessionId
  const { data: session, isLoading: isSessionLoading } = useQuery({
    queryKey: ["app-dev-preview-session", sessionId],
    queryFn: ({ signal }) => sessionsApi.getSession(sessionId, { signal }),
    refetchInterval: 8000,
  })
  const canStartPreview = canRequestPreviewStart(
    session,
    liveSession?.status,
    liveSession?.viewer_role,
  )
  const isWaitingForInput =
    session?.status === "waiting_for_input" ||
    liveSession?.status === "waiting_for_input"
  const isSessionRunning =
    session?.status === "running" || liveSession?.status === "running"
  const actionPending =
    isStreaming || pendingRequestSessionId === sessionId || isSessionRunning
  const isReadOnly =
    session?.viewer_role === "viewer" || liveSession?.viewer_role === "viewer"
  const registeredUrl = session?.preview_url?.trim()
  const baseUrl = registeredUrl ? resolvePreviewUrl(registeredUrl) : null
  const { data: probe, isLoading: isProbeLoading } = useQuery({
    queryKey: ["app-dev-preview-probe", sessionId, baseUrl],
    queryFn: () => sessionsApi.probeSessionUrl(sessionId, baseUrl!),
    refetchInterval: 5000,
    retry: false,
    enabled: Boolean(baseUrl),
  })

  useEffect(() => {
    if (pendingRequestSessionId !== sessionId || isStreaming) return
    const timer = window.setTimeout(() => {
      setPendingRequestSessionId((current) => current === sessionId ? null : current)
    }, 1500)
    return () => window.clearTimeout(timer)
  }, [isStreaming, pendingRequestSessionId, sessionId])

  const handleStartPreview = useCallback(() => {
    if (actionPending || !canStartPreview) return
    setRequestedSessionId(sessionId)
    setPendingRequestSessionId(sessionId)
    const isFirstSend =
      (useChatStore.getState().messages[sessionId]?.length ?? 0) === 0
    requestPreviewStart(
      sessionId,
      (targetSessionId, message, mode) => {
        void getSocket().send(targetSessionId, message, mode)
      },
      projectContext,
      isFirstSend,
    )
  }, [actionPending, canStartPreview, projectContext, sessionId])

  if (isSessionLoading || (baseUrl && isProbeLoading)) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
        <Loader2 size={14} className="animate-spin" />
        加载中...
      </div>
    )
  }

  if (!baseUrl) {
    return (
      <PreviewNotReady
        reason="智能体启动并检查应用后，会在这里登记实际预览地址。"
        actionLabel={
          isWaitingForInput
            ? "请先完成当前对话"
            : startRequested
              ? "再次启动预览"
              : "启动预览"
        }
        actionPending={actionPending}
        actionDisabled={!canStartPreview}
        onAction={isReadOnly ? undefined : handleStartPreview}
      />
    )
  }

  if (!probe?.reachable) {
    return (
      <PreviewNotReady
        reason="页面预览正在启动或暂时不可访问。可以稍后刷新，或让智能体重新检查运行状态。"
        actionLabel={
          isWaitingForInput
            ? "请先完成当前对话"
            : startRequested
              ? "再次检查预览"
              : "重新启动预览"
        }
        actionPending={actionPending}
        actionDisabled={!canStartPreview}
        onAction={isReadOnly ? undefined : handleStartPreview}
      />
    )
  }

  return (
    <PreviewBrowser
      key={`${sessionId}:${baseUrl}`}
      sessionId={sessionId}
      baseUrl={baseUrl}
    />
  )
}

// ── 未就绪占位 ────────────────────────────────────────────────

export function PreviewNotReady({
  reason,
  title = "页面预览未就绪",
  actionLabel,
  actionPending = false,
  actionDisabled = false,
  onAction,
}: {
  reason: string
  title?: string
  actionLabel?: string
  /** 智能体处理中。为 true 时不渲染操作按钮。 */
  actionPending?: boolean
  actionDisabled?: boolean
  onAction?: () => void
}) {
  return (
    <div className="flex h-full flex-col items-center justify-center px-6 text-center">
      <div className="flex h-12 w-12 items-center justify-center rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--muted-foreground))]">
        <MonitorOff size={20} />
      </div>
      <div className="mt-4 max-w-sm">
        <p className="text-sm font-medium text-[hsl(var(--foreground))]">{title}</p>
        <p className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">{reason}</p>
      </div>
      {/* 智能体正在处理时按钮整个不渲染，而不是显示成 loading 态：
          这时候点它也没用，聊天区已经在表达"正在处理"了。 */}
      {actionLabel && onAction && !actionPending ? (
        <button
          type="button"
          disabled={actionDisabled}
          onClick={onAction}
          className="mt-5 inline-flex h-9 items-center justify-center gap-2 rounded-lg bg-[hsl(var(--primary))] px-4 text-xs font-medium text-[hsl(var(--primary-foreground))] transition-colors hover:bg-[hsl(var(--primary))]/90 disabled:cursor-not-allowed disabled:opacity-60"
        >
          <Play size={14} />
          {actionLabel}
        </button>
      ) : null}
    </div>
  )
}

// ── 浏览器容器 ────────────────────────────────────────────────

type Viewport = "desktop" | "mobile"

function PreviewBrowser({
  sessionId,
  baseUrl,
}: {
  sessionId: string
  baseUrl: string
}) {
  const [viewport, setViewport] = useState<Viewport>("desktop")
  const [iframeUrl, setIframeUrl] = useState(baseUrl)
  // 地址栏只显示 path 部分，不含 origin
  const [inputPath, setInputPath] = useState(() => previewPath(baseUrl))
  const [refreshKey, setRefreshKey] = useState(0)
  const [fullscreen, setFullscreen] = useState(false)
  const [selecting, setSelecting] = useState(false)
  const [iframeLoaded, setIframeLoaded] = useState(false)
  const [selectionBridgeReady, setSelectionBridgeReady] = useState(false)
  const [useProxyPreview, setUseProxyPreview] = useState(false)
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const requestIdRef = useRef<string | null>(null)
  const addPendingContext = useUiBridgeStore((state) => state.addPendingContext)

  const postToIframe = useCallback((action: string, requestId: string) => {
    iframeRef.current?.contentWindow?.postMessage(
      {
        __bladeBridge: true,
        direction: "host-to-agent",
        action,
        payload: { requestId },
      },
      "*",
    )
  }, [])

  const cancelSelection = useCallback(() => {
    const requestId = requestIdRef.current ?? buildRequestId()
    postToIframe("blade:cancelPageElementSelection", requestId)
    requestIdRef.current = null
    setSelecting(false)
  }, [postToIframe])

  const startSelection = useCallback(() => {
    const requestId = buildRequestId()
    requestIdRef.current = requestId
    setSelecting(true)
    if (!selectionBridgeReady && !useProxyPreview) {
      setIframeLoaded(false)
      setUseProxyPreview(true)
      setRefreshKey((key) => key + 1)
      return
    }
    postToIframe("blade:startPageElementSelection", requestId)
  }, [postToIframe, selectionBridgeReady, useProxyPreview])

  useEffect(() => {
    const listener = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return
      if (!isBladeBridgeMessage(event.data)) return
      const { action, payload } = event.data
      const requestId = typeof payload?.requestId === "string" ? payload.requestId : ""

      if (action === "blade:pageElementSelectionReady") {
        setSelectionBridgeReady(true)
        if (!requestId && selecting && requestIdRef.current) {
          postToIframe("blade:startPageElementSelection", requestIdRef.current)
        }
        return
      }

      if (action === "blade:pageElementSelectionCancelled") {
        if (!requestId || requestId === requestIdRef.current) {
          requestIdRef.current = null
          setSelecting(false)
        }
        return
      }

      if (action !== "blade:pageElementSelected") return
      if (requestId !== requestIdRef.current) return
      const page = typeof payload?.page === "object" && payload.page !== null
        ? payload.page as Record<string, unknown>
        : {}
      const pageUrl = typeof page.url === "string" ? page.url : iframeUrl
      const pageTitle = typeof page.title === "string" ? page.title : "页面预览"
      const result = buildHtmlElementSelectionContext({
        filePath: pageUrl,
        fileName: pageTitle,
        title: pageTitle,
        pageUrl,
        sourceKind: "running_page",
        selection: payload?.selection as never,
      })
      addPendingContext(sessionId, {
        label: result.label,
        content: result.content,
        imageUrl: result.imageUrl,
      })
      requestIdRef.current = null
      setSelecting(false)
      if (result.context.screenshot?.included) {
        toast.success("页面内容和截图已加入上下文，可以输入修改意见")
      } else if (result.context.screenshot?.included === false) {
        toast.warning("页面内容已加入上下文，截图未生成，将使用文本定位")
      } else {
        toast.success("页面内容已加入上下文，可以输入修改意见")
      }
    }

    window.addEventListener("message", listener)
    return () => window.removeEventListener("message", listener)
  }, [addPendingContext, iframeUrl, postToIframe, selecting, sessionId])

  // 服务端代理探测，避免浏览器 CORS 限制
  const probeUrl = baseUrl
  const { data: probeResult, isLoading: probing } = useQuery({
    queryKey: ["app-dev-preview-probe", sessionId, probeUrl],
    queryFn: () => sessionsApi.probeSessionUrl(sessionId, probeUrl),
    refetchInterval: 5_000,
    retry: false,
  })
  const reachable = probeResult?.reachable
  const requiresProxy = probeResult?.requires_proxy ?? false
  const { data: browserReachable } = useQuery({
    queryKey: ["app-dev-preview-browser-probe", sessionId, probeUrl],
    queryFn: ({ signal }) => probePreviewFromBrowser(probeUrl, signal),
    refetchInterval: 5_000,
    retry: false,
    enabled: Boolean(reachable) && !requiresProxy,
  })
  const iframeSrc = useProxyPreview ? buildPreviewProxyUrl(sessionId, iframeUrl) : iframeUrl

  useEffect(() => {
    if (!shouldFallbackToPreviewProxy({
      reachable: Boolean(reachable),
      browserReachable,
      iframeLoaded,
      requiresProxy,
      selectionBridgeReady,
      useProxyPreview,
    })) return
    const timer = window.setTimeout(() => {
      setUseProxyPreview(true)
      setRefreshKey((k) => k + 1)
    }, 1000)
    return () => window.clearTimeout(timer)
  }, [
    browserReachable,
    iframeLoaded,
    reachable,
    requiresProxy,
    selectionBridgeReady,
    useProxyPreview,
  ])

  function navigate(path: string) {
    const normalizedPath = path.trim().startsWith("/") ? path.trim() : `/${path.trim()}`
    const target = new URL(normalizedPath, new URL("/", baseUrl)).toString()
    cancelSelection()
    setIframeUrl(target)
    setInputPath(normalizedPath)
    setIframeLoaded(false)
    setSelectionBridgeReady(false)
    setUseProxyPreview(false)
    setRefreshKey((k) => k + 1)
  }

  function handleInputKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") navigate(inputPath)
  }

  function handleRefresh() {
    cancelSelection()
    setIframeLoaded(false)
    setSelectionBridgeReady(false)
    setUseProxyPreview(false)
    setRefreshKey((k) => k + 1)
  }

  function handleHome() {
    navigate(previewPath(baseUrl))
  }

  if (probing) {
    return (
      <div className="flex h-full flex-col">
        <NavBar
          viewport={viewport}
          setViewport={setViewport}
          inputPath={inputPath}
          setInputPath={setInputPath}
          onKeyDown={handleInputKeyDown}
          onRefresh={handleRefresh}
          onHome={handleHome}
          onStartSelection={startSelection}
          onCancelSelection={cancelSelection}
          selecting={selecting}
          selectionReady={iframeLoaded || selectionBridgeReady}
          iframeUrl={iframeUrl}
          fullscreen={fullscreen}
          setFullscreen={setFullscreen}
        />
        <div className="flex flex-1 items-center justify-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
          <Loader2 size={14} className="animate-spin" />
          探测服务中...
        </div>
      </div>
    )
  }

  if (!reachable) {
    return (
      <div className="flex h-full flex-col">
        <NavBar
          viewport={viewport}
          setViewport={setViewport}
          inputPath={inputPath}
          setInputPath={setInputPath}
          onKeyDown={handleInputKeyDown}
          onRefresh={handleRefresh}
          onHome={handleHome}
          onStartSelection={startSelection}
          onCancelSelection={cancelSelection}
          selecting={selecting}
          selectionReady={iframeLoaded || selectionBridgeReady}
          iframeUrl={iframeUrl}
          fullscreen={fullscreen}
          setFullscreen={setFullscreen}
        />
        <PreviewNotReady reason="服务正在启动，请稍候..." />
      </div>
    )
  }

  return (
    <div className={`flex flex-col ${fullscreen ? "fixed inset-0 z-50 bg-[hsl(var(--background))]" : "h-full"}`}>
      <NavBar
        viewport={viewport}
        setViewport={setViewport}
        inputPath={inputPath}
        setInputPath={setInputPath}
        onKeyDown={handleInputKeyDown}
        onRefresh={handleRefresh}
        onHome={handleHome}
        onStartSelection={startSelection}
        onCancelSelection={cancelSelection}
        selecting={selecting}
        selectionReady={iframeLoaded || selectionBridgeReady}
        iframeUrl={iframeUrl}
        fullscreen={fullscreen}
        setFullscreen={setFullscreen}
      />
      <div className="flex min-h-0 flex-1 items-start justify-center overflow-auto bg-[hsl(var(--muted))]/30">
        <iframe
          ref={iframeRef}
          key={refreshKey}
          src={iframeSrc}
          title="页面预览"
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
          className="app-dev-preview-frame h-full border-0 transition-colors"
          style={{ width: viewport === "mobile" ? "min(390px, 100%)" : "100%" }}
          onLoad={() => setIframeLoaded(true)}
        />
      </div>
    </div>
  )
}

// ── 导航栏 ────────────────────────────────────────────────────

interface NavBarProps {
  viewport: Viewport
  setViewport: (v: Viewport) => void
  inputPath: string
  setInputPath: (v: string) => void
  onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => void
  onRefresh: () => void
  onHome: () => void
  onStartSelection: () => void
  onCancelSelection: () => void
  selecting: boolean
  selectionReady: boolean
  iframeUrl: string
  fullscreen: boolean
  setFullscreen: (v: boolean) => void
}

function NavBar({
  viewport,
  setViewport,
  inputPath,
  setInputPath,
  onKeyDown,
  onRefresh,
  onHome,
  onStartSelection,
  onCancelSelection,
  selecting,
  selectionReady,
  iframeUrl,
  fullscreen,
  setFullscreen,
}: NavBarProps) {
  return (
    <div className="app-dev-preview-toolbar flex items-center gap-2 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2">
      {/* 视口切换 */}
      <div className="flex shrink-0 items-center gap-0.5 rounded-lg border border-[hsl(var(--border))] p-0.5">
        <button
          type="button"
          onClick={() => setViewport("desktop")}
          title="桌面视图"
          className={`rounded p-1 transition-colors ${
            viewport === "desktop"
              ? "bg-[hsl(var(--muted))] text-[hsl(var(--foreground))]"
              : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
          }`}
        >
          <Monitor size={14} />
        </button>
        <button
          type="button"
          onClick={() => setViewport("mobile")}
          title="移动视图"
          className={`rounded p-1 transition-colors ${
            viewport === "mobile"
              ? "bg-[hsl(var(--muted))] text-[hsl(var(--foreground))]"
              : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
          }`}
        >
          <Smartphone size={14} />
        </button>
      </div>

      {/* 地址栏 */}
      <div className="flex min-w-0 flex-1 items-center gap-1 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-2 py-1">
        <button
          type="button"
          onClick={onHome}
          title="回到首页"
          className="shrink-0 text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
        >
          <Home size={12} />
        </button>
        <input
          type="text"
          value={inputPath}
          onChange={(e) => setInputPath(e.target.value)}
          onKeyDown={onKeyDown}
          className="min-w-0 flex-1 bg-transparent text-xs text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground))]"
          spellCheck={false}
          placeholder="/"
        />
        <a
          href={iframeUrl}
          target="_blank"
          rel="noopener noreferrer"
          title="在新标签页打开"
          className="shrink-0 text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
        >
          <ExternalLink size={12} />
        </a>
        <button
          type="button"
          onClick={onRefresh}
          title="刷新"
          className="shrink-0 text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
        >
          <RefreshCw size={12} />
        </button>
      </div>

      {selecting ? (
        <button
          type="button"
          onClick={onCancelSelection}
          className="flex shrink-0 items-center gap-1 rounded-lg px-2 py-1.5 text-xs bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] transition-colors duration-[120ms] ease-out hover:bg-[hsl(var(--swf-primary-hover))]"
          style={{ color: "#fff" }}
        >
          <X size={12} />
          取消选择
        </button>
      ) : (
        <button
          type="button"
          onClick={onStartSelection}
          disabled={!selectionReady}
          title={selectionReady ? "点击后在页面预览中选择要调整的内容" : "页面加载完成后可选择界面内容"}
          className="flex shrink-0 items-center gap-1 rounded-lg border border-[hsl(var(--border))] px-2 py-1.5 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-45"
        >
          <Crosshair size={12} />
          <span className="app-dev-preview-selection-label">选择界面内容</span>
        </button>
      )}

      {/* 全屏 */}
      <button
        type="button"
        onClick={() => setFullscreen(!fullscreen)}
        title={fullscreen ? "退出全屏" : "全屏预览"}
        className="shrink-0 rounded-lg border border-[hsl(var(--border))] p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
      >
        <Maximize2 size={14} />
      </button>
    </div>
  )
}

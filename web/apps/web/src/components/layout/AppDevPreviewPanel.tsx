import {
  buildHtmlElementSelectionContext,
  clearSessionAnalyticsContext,
  getAuthedUrl,
  getSocket,
  sessionsApi,
  setSessionAnalyticsContext,
  trackSessionEventOnce,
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
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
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
const SELECTION_UNAVAILABLE_HINT = "当前页面无法选择界面内容，可以直接在下面描述要改的地方"
// 切到代理后验证渲染结果：iframe 的 load 不等应用自己的异步首屏，所以轮询而不是等一次
const SELECTION_PROBE_INTERVAL_MS = 200
const SELECTION_PROBE_TIMEOUT_MS = 3_000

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
  proxyBreaksPage,
}: {
  reachable: boolean
  browserReachable: boolean | undefined
  iframeLoaded: boolean
  requiresProxy: boolean
  selectionBridgeReady: boolean
  useProxyPreview: boolean
  proxyBreaksPage: boolean
}): boolean {
  return (
    reachable
    && !selectionBridgeReady
    && !useProxyPreview
    && !proxyBreaksPage
    && (requiresProxy || browserReachable === false || !iframeLoaded)
  )
}

/**
 * 选择界面内容要求页面里有桥接脚本，而桥接只有预览代理会注入，所以直连页面点击时会切代理。
 *
 * 代理会把页面挪到 Blade 后端的地址下，页面里 `/` 开头的资源引用随之全部指向 Blade 后端，
 * 构建产物和 dev server 会因此白屏（#1426 修的就是这个）；而样式脚本全内联的单文件页面
 * 走代理完全正常。切之前无法预判，所以改成切过去实测一次：白了就退回直连并记下
 * `proxyBreaksPage`，这个页面之后不再重试。
 *
 * `iframeLoaded` 参与判定是必要的：桥接在脚本执行时就发首次 ready，可能早于父页面注册
 * message 监听而丢失，只认 `selectionBridgeReady` 会让按钮永久灰死。
 */
export function canSelectPageElements({
  selectionBridgeReady,
  iframeLoaded,
  proxyBreaksPage,
}: {
  selectionBridgeReady: boolean
  iframeLoaded: boolean
  proxyBreaksPage: boolean
}): boolean {
  if (proxyBreaksPage) return false
  return selectionBridgeReady || iframeLoaded
}

type ProbeElement = { getBoundingClientRect?: () => { width: number; height: number } }

/**
 * 代理页面与 Blade 主界面同源，父窗口能直接读它的 DOM，用来判断应用是否真的渲染出来了。
 *
 * 只看有没有**可见**内容：现代前端应用的 HTML 是个空壳，脚本挂掉时 body 里只剩一个空容器。
 * `innerText` 本身是排版后的文本，隐藏节点和 `<noscript>` 不计入；媒体元素则要求真的占了
 * 位置，否则隐藏的图标雪碧图会把坏掉的页面判成正常。读不到（跨源或异常）一律当作没渲染。
 */
export function hasRenderedContent(body: {
  innerText?: string | null
  querySelectorAll?: (selector: string) => ArrayLike<ProbeElement>
} | null | undefined): boolean {
  if (!body) return false
  if ((body.innerText ?? "").trim().length > 0) return true
  const media = body.querySelectorAll?.("img, canvas, svg, video, picture") ?? []
  return Array.from(media).some((el) => {
    const rect = el.getBoundingClientRect?.()
    return Boolean(rect && rect.width > 0 && rect.height > 0)
  })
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
  useLayoutEffect(() => {
    const context = setSessionAnalyticsContext(sessionId, {
      surface: "software_factory",
      ...(projectContext?.id == null ? {} : { projectId: projectContext.id }),
    })
    return () => {
      clearSessionAnalyticsContext(sessionId, context)
    }
  }, [projectContext?.id, sessionId])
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
    if (!baseUrl || !probe?.reachable) return
    trackSessionEventOnce(
      `factory-preview-reachable:${sessionId}:${baseUrl}`,
      "factory_preview_reachable",
      sessionId,
    )
  }, [baseUrl, probe?.reachable, sessionId])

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
  const [proxyBreaksPage, setProxyBreaksPage] = useState(false)
  // 桥接就绪的镜像，供超时回调读取（state 会被闭包捕获成旧值）
  const bridgeReadyRef = useRef(false)
  // 为了拿桥接而切到代理、等待验证渲染结果时为 true
  const probingSelectionRef = useRef(false)
  const probeTimerRef = useRef<number | null>(null)
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const requestIdRef = useRef<string | null>(null)
  const addPendingContext = useUiBridgeStore((state) => state.addPendingContext)
  const selectionReady = canSelectPageElements({
    selectionBridgeReady,
    iframeLoaded,
    proxyBreaksPage,
  })
  const selectionHint = selectionReady
    ? "点击后在页面预览中选择要调整的内容"
    : proxyBreaksPage
      ? SELECTION_UNAVAILABLE_HINT
      : "页面加载完成后可选择界面内容"

  useEffect(() => {
    trackSessionEventOnce(
      `factory-preview-opened:${sessionId}:${baseUrl}`,
      "factory_preview_opened",
      sessionId,
    )
  }, [baseUrl, sessionId])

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
    if (!selectionReady) {
      toast.info(selectionHint)
      return
    }
    const requestId = buildRequestId()
    requestIdRef.current = requestId
    setSelecting(true)
    if (!selectionBridgeReady && !useProxyPreview) {
      // 直连页面没有桥接，切到代理试一次。切完由 onLoad 验证是否真的渲染出来，
      // 白了就退回直连——见 canSelectPageElements 的说明。
      probingSelectionRef.current = true
      bridgeReadyRef.current = false
      setIframeLoaded(false)
      setUseProxyPreview(true)
      setRefreshKey((key) => key + 1)
      return
    }
    postToIframe("blade:startPageElementSelection", requestId)
  }, [postToIframe, selectionBridgeReady, selectionHint, selectionReady, useProxyPreview])

  const onIframeLoad = useCallback(() => {
    setIframeLoaded(true)
    if (!probingSelectionRef.current) return
    // iframe 的 load 不会等应用自己的异步首屏（动态 chunk、接口回来才渲染），
    // 所以在上限内轮询，一旦通过就立刻停，只有到点还不通过才判定代理救不了这个页面。
    const deadline = Date.now() + SELECTION_PROBE_TIMEOUT_MS
    const check = () => {
      if (!probingSelectionRef.current) return
      let rendered = false
      try {
        rendered = hasRenderedContent(iframeRef.current?.contentDocument?.body)
      } catch {
        rendered = false
      }
      // 两个条件都要满足才算这次代理可用：页面真的画出来了，且桥接确实活着。
      // 只看渲染会把「壳里有占位文字但脚本已挂」判成正常，只看桥接则页面白了也留在代理上。
      // 这里的桥接消息不会丢——iframe 是在组件已挂载时重载的，监听器早就注册好了。
      if (rendered && bridgeReadyRef.current) {
        probingSelectionRef.current = false
        return
      }
      if (Date.now() < deadline) {
        probeTimerRef.current = window.setTimeout(check, SELECTION_PROBE_INTERVAL_MS)
        return
      }
      probingSelectionRef.current = false
      setProxyBreaksPage(true)
      setSelecting(false)
      requestIdRef.current = null
      bridgeReadyRef.current = false
      setSelectionBridgeReady(false)
      setIframeLoaded(false)
      setUseProxyPreview(false)
      setRefreshKey((key) => key + 1)
      toast.info(SELECTION_UNAVAILABLE_HINT)
    }
    probeTimerRef.current = window.setTimeout(check, SELECTION_PROBE_INTERVAL_MS)
  }, [])

  useEffect(() => () => {
    if (probeTimerRef.current) window.clearTimeout(probeTimerRef.current)
  }, [])

  useEffect(() => {
    const listener = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return
      if (!isBladeBridgeMessage(event.data)) return
      const { action, payload } = event.data
      const requestId = typeof payload?.requestId === "string" ? payload.requestId : ""

      if (action === "blade:pageElementSelectionReady") {
        bridgeReadyRef.current = true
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
      proxyBreaksPage,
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
    proxyBreaksPage,
  ])

  function navigate(path: string) {
    const normalizedPath = path.trim().startsWith("/") ? path.trim() : `/${path.trim()}`
    const target = new URL(normalizedPath, new URL("/", baseUrl)).toString()
    cancelSelection()
    setIframeUrl(target)
    setInputPath(normalizedPath)
    setIframeLoaded(false)
    setSelectionBridgeReady(false)
    bridgeReadyRef.current = false
    setUseProxyPreview(false)
    setProxyBreaksPage(false)
    probingSelectionRef.current = false
    setRefreshKey((k) => k + 1)
  }

  function handleInputKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") navigate(inputPath)
  }

  function handleRefresh() {
    cancelSelection()
    setIframeLoaded(false)
    setSelectionBridgeReady(false)
    bridgeReadyRef.current = false
    setUseProxyPreview(false)
    setProxyBreaksPage(false)
    probingSelectionRef.current = false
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
          selectionReady={selectionReady}
          selectionHint={selectionHint}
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
          selectionReady={selectionReady}
          selectionHint={selectionHint}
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
        selectionReady={selectionReady}
        selectionHint={selectionHint}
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
          onLoad={onIframeLoad}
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
  selectionHint: string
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
  selectionHint,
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
          // 用 aria-disabled 而不是 disabled：原生 disabled 连 click 都不派发，用户点了
          // 完全没反应，只有悬停一秒才出 title，触屏上则什么都看不到。这里保持可点，
          // 由 onStartSelection 弹一条说明。
          aria-disabled={!selectionReady}
          title={selectionHint}
          className={`flex shrink-0 items-center gap-1 rounded-lg border border-[hsl(var(--border))] px-2 py-1.5 text-xs transition-colors ${
            selectionReady
              ? "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
              : "cursor-not-allowed text-[hsl(var(--muted-foreground))] opacity-45"
          }`}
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

import {
  getVibeCodingSessionStatus,
  getVibeCodingSessionDebugStatus,
  probeVibeCodingService,
} from "@blade-hq/agent-kit/api/vibe-coding"
import {
  buildHtmlElementSelectionContext,
  getAuthedUrl,
  sessionsApi,
  useUiBridgeStore,
} from "@blade-hq/agent-kit/react"
import { useQuery } from "@tanstack/react-query"
import {
  ExternalLink,
  Crosshair,
  Loader2,
  Maximize2,
  MonitorOff,
  Monitor,
  RefreshCw,
  Smartphone,
  Home,
  X,
} from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"

interface VibeCodingPreviewPanelProps {
  sessionId: string
  variant?: "legacy" | "v2"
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
  return getAuthedUrl(query ? `${proxyPath}?${query}` : proxyPath)
}

export function VibeCodingPreviewPanel({
  sessionId,
  variant = "legacy",
}: VibeCodingPreviewPanelProps) {
  if (variant === "v2") {
    return <VibeCodingV2PreviewPanel sessionId={sessionId} />
  }

  return <LegacyVibeCodingPreviewPanel sessionId={sessionId} />
}

function LegacyVibeCodingPreviewPanel({ sessionId }: { sessionId: string }) {
  const {
    data: sessionStatus,
    isLoading: isSessionStatusLoading,
  } = useQuery({
    queryKey: ["vibe-coding-session-status", sessionId],
    queryFn: () => getVibeCodingSessionStatus(sessionId),
  })
  const {
    data: debugStatus,
    isLoading: isDebugStatusLoading,
  } = useQuery({
    queryKey: ["vibe-coding-debug-status", sessionId],
    queryFn: () => getVibeCodingSessionDebugStatus(sessionId),
    refetchInterval: 8_000,
    enabled: Boolean(sessionId),
  })

  if (isSessionStatusLoading || isDebugStatusLoading) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
        <Loader2 size={14} className="animate-spin" />
        加载中...
      </div>
    )
  }

  const running = debugStatus?.running ?? false
  const port = sessionStatus?.test_port

  if (!running || !port) {
    return (
      <NotReady reason="请先在「服务管理」中启动调试服务" />
    )
  }

  const baseUrl = `http://${window.location.hostname}:${port}`
  return <PreviewBrowser sessionId={sessionId} baseUrl={baseUrl} probeMode="legacy" />
}


function VibeCodingV2PreviewPanel({ sessionId }: { sessionId: string }) {
  const { data: session, isLoading: isSessionLoading } = useQuery({
    queryKey: ["vibe-coding-v2-preview-session", sessionId],
    queryFn: ({ signal }) => sessionsApi.getSession(sessionId, { signal }),
    refetchInterval: 8000,
  })
  // 同号映射后端口动态分配，约定第一个（最小）端口为前端、用户访问入口。
  // 后端已按端口升序返回，取第一个即可。
  const previewPort = session?.ports?.[0]
  const baseUrl = previewPort ? `http://${window.location.hostname}:${previewPort.host_port}` : null
  const { data: probe, isLoading: isProbeLoading } = useQuery({
    queryKey: ["vibe-coding-v2-preview-probe", sessionId, baseUrl],
    queryFn: () => sessionsApi.probeSessionUrl(sessionId, baseUrl!),
    refetchInterval: 5000,
    retry: false,
    enabled: Boolean(baseUrl),
  })

  if (isSessionLoading || (baseUrl && isProbeLoading)) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
        <Loader2 size={14} className="animate-spin" />
        加载中...
      </div>
    )
  }

  if (!baseUrl) {
    return <NotReady reason="当前会话还没有可用的页面预览入口。请继续对话，让智能体启动或更新前端预览。" />
  }

  if (!probe?.reachable) {
    return <NotReady reason="页面预览正在启动或暂时不可访问。可以稍后刷新，或继续对话让智能体检查运行状态。" />
  }

  return (
    <PreviewBrowser
      key={`${sessionId}:${baseUrl}`}
      sessionId={sessionId}
      baseUrl={baseUrl}
      probeMode="session-url"
    />
  )
}

// ── 未就绪占位 ────────────────────────────────────────────────

function NotReady({ reason, title = "页面预览未就绪" }: { reason: string; title?: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--muted-foreground))]">
        <MonitorOff size={18} />
      </div>
      <div>
        <p className="text-sm font-medium text-[hsl(var(--foreground))]">{title}</p>
        <p className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">{reason}</p>
      </div>
    </div>
  )
}

// ── 浏览器容器 ────────────────────────────────────────────────

type Viewport = "desktop" | "mobile"

function PreviewBrowser({
  sessionId,
  baseUrl,
  probeMode,
}: {
  sessionId: string
  baseUrl: string
  probeMode: "legacy" | "session-url"
}) {
  const [viewport, setViewport] = useState<Viewport>("desktop")
  const [iframeUrl, setIframeUrl] = useState(baseUrl)
  // 地址栏只显示 path 部分，不含 origin
  const [inputPath, setInputPath] = useState("/")
  const [refreshKey, setRefreshKey] = useState(0)
  const [fullscreen, setFullscreen] = useState(false)
  const [selecting, setSelecting] = useState(false)
  const [iframeReady, setIframeReady] = useState(false)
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
    postToIframe("blade:startPageElementSelection", requestId)
  }, [postToIframe])

  useEffect(() => {
    const listener = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return
      if (!isBladeBridgeMessage(event.data)) return
      const { action, payload } = event.data
      const requestId = typeof payload?.requestId === "string" ? payload.requestId : ""

      if (action === "blade:pageElementSelectionReady") {
        setIframeReady(true)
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
  const probeUrl = `${baseUrl}/`
  const { data: probeResult, isLoading: probing } = useQuery({
    queryKey: ["vibe-coding-preview-probe", probeMode, sessionId, probeUrl],
    queryFn: () => (
      probeMode === "session-url"
        ? sessionsApi.probeSessionUrl(sessionId, probeUrl)
        : probeVibeCodingService(sessionId, probeUrl)
    ),
    refetchInterval: 5_000,
    retry: false,
  })
  const reachable = probeResult?.reachable
  const iframeSrc = useProxyPreview ? buildPreviewProxyUrl(sessionId, iframeUrl) : iframeUrl

  useEffect(() => {
    if (!reachable || iframeReady || useProxyPreview) return
    const timer = window.setTimeout(() => {
      setUseProxyPreview(true)
      setRefreshKey((k) => k + 1)
    }, 1000)
    return () => window.clearTimeout(timer)
  }, [iframeReady, reachable, useProxyPreview])

  function navigate(path: string) {
    const normalizedPath = path.trim().startsWith("/") ? path.trim() : `/${path.trim()}`
    const target = `${baseUrl}${normalizedPath}`
    cancelSelection()
    setIframeUrl(target)
    setInputPath(normalizedPath)
    setIframeReady(false)
    setUseProxyPreview(false)
    setRefreshKey((k) => k + 1)
  }

  function handleInputKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") navigate(inputPath)
  }

  function handleRefresh() {
    cancelSelection()
    setIframeReady(false)
    setUseProxyPreview(false)
    setRefreshKey((k) => k + 1)
  }

  function handleHome() {
    navigate("/")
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
          selectionReady={iframeReady}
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
          selectionReady={iframeReady}
          iframeUrl={iframeUrl}
          fullscreen={fullscreen}
          setFullscreen={setFullscreen}
        />
        <NotReady reason="服务正在启动，请稍候..." />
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
        selectionReady={iframeReady}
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
          className="h-full border-0 transition-all"
          style={{ width: viewport === "mobile" ? "390px" : "100%" }}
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
    <div className="flex items-center gap-2 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2">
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
          className="flex shrink-0 items-center gap-1 rounded-lg bg-blue-500 px-2 py-1.5 text-xs text-white transition-colors hover:bg-blue-600"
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
          选择界面内容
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

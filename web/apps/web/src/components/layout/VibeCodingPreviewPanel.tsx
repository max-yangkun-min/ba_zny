import {
  getVibeCodingSessionStatus,
  getVibeCodingSessionDebugStatus,
  probeVibeCodingService,
} from "@agent/core/api/vibe-coding"
import { useQuery } from "@tanstack/react-query"
import {
  ExternalLink,
  Loader2,
  Maximize2,
  MonitorOff,
  Monitor,
  RefreshCw,
  Smartphone,
  Home,
} from "lucide-react"
import { useRef, useState } from "react"

interface VibeCodingPreviewPanelProps {
  sessionId: string
}

export function VibeCodingPreviewPanel({ sessionId }: VibeCodingPreviewPanelProps) {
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
  return <PreviewBrowser sessionId={sessionId} baseUrl={baseUrl} />
}

// ── 未就绪占位 ────────────────────────────────────────────────

function NotReady({ reason }: { reason: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      <div className="flex h-11 w-11 items-center justify-center rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--muted-foreground))]">
        <MonitorOff size={18} />
      </div>
      <div>
        <p className="text-sm font-medium text-[hsl(var(--foreground))]">测试服务未就绪</p>
        <p className="mt-1 text-xs leading-5 text-[hsl(var(--muted-foreground))]">{reason}</p>
      </div>
    </div>
  )
}

// ── 浏览器容器 ────────────────────────────────────────────────

type Viewport = "desktop" | "mobile"

function PreviewBrowser({ sessionId, baseUrl }: { sessionId: string; baseUrl: string }) {
  const [viewport, setViewport] = useState<Viewport>("desktop")
  const [iframeUrl, setIframeUrl] = useState(baseUrl)
  // 地址栏只显示 path 部分，不含 origin
  const [inputPath, setInputPath] = useState("/")
  const [refreshKey, setRefreshKey] = useState(0)
  const [fullscreen, setFullscreen] = useState(false)
  const iframeRef = useRef<HTMLIFrameElement>(null)

  // 服务端代理探测，避免浏览器 CORS 限制
  const { data: probeResult, isLoading: probing } = useQuery({
    queryKey: ["vibe-coding-probe", sessionId],
    queryFn: () => probeVibeCodingService(sessionId),
    refetchInterval: 5_000,
    retry: false,
  })
  const reachable = probeResult?.reachable

  function navigate(path: string) {
    const normalizedPath = path.trim().startsWith("/") ? path.trim() : `/${path.trim()}`
    const target = `${baseUrl}${normalizedPath}`
    setIframeUrl(target)
    setInputPath(normalizedPath)
    setRefreshKey((k) => k + 1)
  }

  function handleInputKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") navigate(inputPath)
  }

  function handleRefresh() {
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
        iframeUrl={iframeUrl}
        fullscreen={fullscreen}
        setFullscreen={setFullscreen}
      />
      <div className="flex min-h-0 flex-1 items-start justify-center overflow-auto bg-[hsl(var(--muted))]/30">
        <iframe
          key={refreshKey}
          ref={iframeRef}
          src={iframeUrl}
          title="测试预览"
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

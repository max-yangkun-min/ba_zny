import {
  getVibeCodingSessionStatus,
  startVibeCodingService,
  stopVibeCodingService,
} from "@agent/core/api/vibe-coding"
import { getSocket } from "@agent/core"
import { useQuery } from "@tanstack/react-query"
import { ExternalLink, Loader2, ScrollText, Square, Triangle, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"

interface VibeCodingServicePanelProps {
  sessionId: string
}

export function VibeCodingServicePanel({ sessionId }: VibeCodingServicePanelProps) {
  const [toggling, setToggling] = useState(false)
  const [showLogs, setShowLogs] = useState(false)

  const { data: status, isLoading, refetch } = useQuery({
    queryKey: ["vibe-coding-session-status", sessionId],
    queryFn: () => getVibeCodingSessionStatus(sessionId),
    refetchInterval: 8_000,
  })

  async function handleToggle() {
    if (!status) return
    setToggling(true)
    try {
      if (status.running) {
        await stopVibeCodingService(sessionId)
        setShowLogs(false)
      } else {
        await startVibeCodingService(sessionId)
      }
      void refetch()
    } catch (err) {
      toast.error((err as Error).message || "操作失败")
    } finally {
      setToggling(false)
    }
  }

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
        <Loader2 size={14} className="animate-spin" />
        加载中...
      </div>
    )
  }

  if (!status) return null

  const running = status.running
  const deployRunning = status.deploy_running ?? false

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 服务信息区 */}
      <div className="flex flex-col gap-4 p-4">
        {/* 调试服务 */}
        <div className="flex flex-col gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
          <p className="text-xs font-medium tracking-wide text-[hsl(var(--muted-foreground))] uppercase">
            调试服务
          </p>
          <div className="flex items-center gap-2">
            <span
              className={[
                "flex items-center gap-1.5 text-sm font-medium",
                running ? "text-green-400" : "text-[hsl(var(--muted-foreground))]",
              ].join(" ")}
            >
              <span
                className={[
                  "size-2 shrink-0 rounded-full",
                  running ? "bg-green-400" : "bg-[hsl(var(--muted-foreground))]",
                ].join(" ")}
              />
              {running ? "运行中" : "已停止"}
            </span>
            {status.test_port && (
              <span className="font-mono text-xs text-[hsl(var(--muted-foreground))]">
                :{status.test_port}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={toggling}
              onClick={handleToggle}
              className={[
                "flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50",
                running
                  ? "bg-red-500/10 text-red-400 hover:bg-red-500/20"
                  : "bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary))]/20",
              ].join(" ")}
            >
              {toggling ? (
                <Loader2 size={12} className="animate-spin" />
              ) : running ? (
                <Square size={12} />
              ) : (
                <Triangle size={12} className="rotate-90" />
              )}
              {running ? "停止服务" : "启动服务"}
            </button>
            {running && status.test_port && (
              <a
                href={`http://localhost:${status.test_port}`}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1.5 rounded-lg bg-[hsl(var(--muted))] px-3 py-1.5 text-xs text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--muted))]/80"
              >
                <ExternalLink size={12} />
                访问
              </a>
            )}
            {running && (
              <button
                type="button"
                onClick={() => setShowLogs((v) => !v)}
                className={[
                  "flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors",
                  showLogs
                    ? "bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))]"
                    : "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]",
                ].join(" ")}
              >
                <ScrollText size={12} />
                日志
              </button>
            )}
          </div>
        </div>

        {/* 部署服务 */}
        <div className="flex flex-col gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
          <p className="text-xs font-medium tracking-wide text-[hsl(var(--muted-foreground))] uppercase">
            部署服务
          </p>
          <div className="flex items-center gap-2">
            <span
              className={[
                "flex items-center gap-1.5 text-sm font-medium",
                deployRunning ? "text-green-400" : "text-[hsl(var(--muted-foreground))]",
              ].join(" ")}
            >
              <span
                className={[
                  "size-2 shrink-0 rounded-full",
                  deployRunning ? "bg-green-400" : "bg-[hsl(var(--muted-foreground))]",
                ].join(" ")}
              />
              {deployRunning ? "运行中" : "未启动"}
            </span>
            {status.deploy_port ? (
              <span className="font-mono text-xs text-[hsl(var(--muted-foreground))]">
                :{status.deploy_port}
              </span>
            ) : (
              <span className="text-xs text-[hsl(var(--muted-foreground))]">未分配端口</span>
            )}
          </div>
        </div>
      </div>

      {/* 日志面板 */}
      {showLogs && running && (
        <LogPanel sessionId={sessionId} onClose={() => setShowLogs(false)} />
      )}
    </div>
  )
}

// ── 日志面板 ──────────────────────────────────────────────────

interface LogPanelProps {
  sessionId: string
  onClose: () => void
}

function LogPanel({ sessionId, onClose }: LogPanelProps) {
  const logRef = useRef<HTMLDivElement>(null)
  const [lines, setLines] = useState<string[]>([])
  const [streaming, setStreaming] = useState(false)

  useEffect(() => {
    const socket = getSocket()

    // biome-ignore lint/suspicious/noExplicitAny: socket.io event payload
    const onLine = (data: any) => {
      if (data?.session_id !== sessionId) return
      setStreaming(true)
      const newLines: string[] = (data.line as string).split("\n").filter((l: string) => l.length > 0)
      setLines((prev) => {
        const next = [...prev, ...newLines]
        return next.length > 2000 ? next.slice(next.length - 2000) : next
      })
    }

    // biome-ignore lint/suspicious/noExplicitAny: socket.io event payload
    const onEnd = (data: any) => {
      if (data?.session_id !== sessionId) return
      setStreaming(false)
    }

    socket.on("vibe:logs:line", onLine)
    socket.on("vibe:logs:end", onEnd)
    socket.emit("vibe:logs:start", { session_id: sessionId })

    return () => {
      socket.emit("vibe:logs:stop", { session_id: sessionId })
      socket.off("vibe:logs:line", onLine)
      socket.off("vibe:logs:end", onEnd)
    }
  }, [sessionId])

  // 自动滚动到底部（lines 变化时触发）
  // biome-ignore lint/correctness/useExhaustiveDependencies: lines change is the trigger for scrolling
  useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [lines])

  return (
    <div className="flex min-h-0 flex-1 flex-col border-t border-[hsl(var(--border))]">
      {/* 日志 header */}
      <div className="flex items-center justify-between border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-1.5">
        <div className="flex items-center gap-2">
          <span
            className={[
              "size-1.5 rounded-full",
              streaming ? "animate-pulse bg-green-400" : "bg-[hsl(var(--muted-foreground))]",
            ].join(" ")}
          />
          <span className="text-xs font-medium text-[hsl(var(--muted-foreground))]">
            {streaming ? "实时日志" : "等待输出..."}
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded p-0.5 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--muted))] hover:text-[hsl(var(--foreground))]"
        >
          <X size={12} />
        </button>
      </div>

      {/* 日志内容 */}
      <div
        ref={logRef}
        className="min-h-0 flex-1 overflow-y-auto bg-[hsl(var(--background))] p-3 font-mono text-[11px] leading-5 text-[hsl(var(--foreground))]"
      >
        {lines.length === 0 ? (
          <span className="text-[hsl(var(--muted-foreground))]">等待日志输出...</span>
        ) : (
          lines.map((line, i) => (
            <div key={i} className="whitespace-pre-wrap break-all">
              {line}
            </div>
          ))
        )}
      </div>
    </div>
  )
}

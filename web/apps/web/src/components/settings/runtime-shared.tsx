import { CircleCheck, CircleX, HelpCircle, Loader2 } from "lucide-react"
import type { ReactNode } from "react"
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@blade-hq/ui/composites/tooltip"


export interface DaemonInstance {
  id: string
  machine_id: string
  label: string
  hostname: string | null
  os: string | null
  arch: string | null
  blade_home: string | null
  workspace: string | null
  online: boolean
  allowed_paths: string[]
  agent_runtimes?: AgentRuntime[]
  daemon_version?: string | null
}

export interface AgentRuntime {
  id: string
  provider: string
  protocol: string
  display_name: string
  version?: string
  status: string
  capabilities?: Record<string, boolean>
  diagnostic?: string | null
}

export interface PlatformVersionResponse {
  version: string
}

export interface DaemonListResponse {
  key: string | null
  instances: DaemonInstance[]
}

const agentCliWindows = new Map<string, Window>()

export function InlineLoading({ label }: { label: string }) {
  return (
    <div className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
      <Loader2 size={12} className="animate-spin" />
      {label}
    </div>
  )
}

export function RuntimeListLoading() {
  return (
    <div className="flex items-center gap-2 rounded-xl border border-border bg-card px-4 py-3 text-xs text-muted-foreground">
      <Loader2 size={14} className="animate-spin" />
      正在加载电脑...
    </div>
  )
}

export function BladeHomeHint() {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <HelpCircle
            size={12}
            className="shrink-0 cursor-help text-muted-foreground"
          />
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-xs text-xs">
          连接程序启动的pid,日志,临时文件存放位置
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

export function AvailabilityBadge({
  available,
  loading = false,
  children,
  className = "",
}: {
  available: boolean
  loading?: boolean
  children: ReactNode
  className?: string
}) {
  const Icon = loading ? Loader2 : available ? CircleCheck : CircleX
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
        loading
          ? "bg-muted text-muted-foreground"
          : available
          ? "bg-swf-success-soft text-swf-success"
          : "bg-muted text-muted-foreground"
      } ${className}`}
    >
      <Icon size={11} className={loading ? "animate-spin" : undefined} />
      {loading ? "加载中" : children}
    </span>
  )
}

export function openAgentCliSession(daemonId: string, runtimeId: string) {
  const path = `/agent-cli/${encodeURIComponent(daemonId)}`
  const windowName = `blade-cli-${daemonId}`
  let target = agentCliWindows.get(daemonId)
  if (!target || target.closed) {
    target = window.open(path, windowName) || undefined
    if (target) {
      agentCliWindows.set(daemonId, target)
    }
  } else {
    target.focus()
  }
  if (!target) {
    window.location.href = `${path}?runtime_id=${encodeURIComponent(runtimeId)}`
    return
  }
  const message = { type: "blade-agent-cli:open-runtime", daemonId, runtimeId }
  for (const delay of [80, 200, 500, 1000]) {
    window.setTimeout(() => target?.postMessage(message, window.location.origin), delay)
  }
}

export function openRoam(daemonId: string) {
  window.open(`/roam/${encodeURIComponent(daemonId)}`, `blade-roam-${daemonId}`)
}

export function getDefaultShellRuntime(os: string | null | undefined) {
  return isWindows(os) ? "powershell" : "bash"
}

function isWindows(os: string | null | undefined) {
  return /^windows/i.test(os?.trim() || "")
}

export function supportsRoam(os: string | null | undefined) {
  return !isWindows(os)
}

/**
 * 终端配色写成内联 style，不走 Tailwind 类。
 *
 * Tailwind v4 按静态字符串扫模板，颜色类藏在常量里能不能被扫到不该由我们赌；
 * 而且这个配色本来就该写死——终端里就是这个样子，跟着主题变浅会让人分不清
 * 哪些是要照抄的内容。
 */
export const CODE_BLOCK_STYLE = { backgroundColor: "hsl(var(--muted))", color: "hsl(var(--foreground))" } as const

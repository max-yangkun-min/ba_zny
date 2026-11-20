import { VersionBadge } from "../layout/VersionBadge"
import { SiteVisitsBadge } from "../layout/SiteVisitsBadge"
import { apiFetch, useAuthStore } from "@/agent"
import { queryKeys } from "@/lib/query-keys"
import { copyToClipboard } from "@/lib/utils"
import { Button } from "@blade-hq/ui/composites/button"
import { useQuery } from "@tanstack/react-query"
import { Check, Copy, ExternalLink, Loader2 } from "lucide-react"
import { useCallback, useState } from "react"
import { toast } from "sonner"

interface SystemInfoResponse {
  python_version: string
  platform: string
  architecture: string
  hostname: string
  git: Record<string, string>
  package_versions: Record<string, string>
  env_groups: Array<{
    group: string
    items: Array<{
      env_var: string
      value: unknown
      default: unknown
      remark: string
    }>
  }>
  startup_env: Record<string, string>
}

function formatSystemInfoText(info: SystemInfoResponse): string {
  const lines: string[] = []

  lines.push("=== 系统信息 ===")
  lines.push("")
  lines.push(`Python: ${info.python_version}`)
  lines.push(`平台: ${info.platform}`)
  lines.push(`主机名: ${info.hostname}`)
  if (info.git.commit) {
    lines.push(`Git Commit: ${info.git.commit}${info.git.commit_date ? ` (${info.git.commit_date})` : ""}`)
  }

  if (Object.keys(info.package_versions).length > 0) {
    lines.push("")
    lines.push("--- 依赖版本 ---")
    for (const [pkg, ver] of Object.entries(info.package_versions)) {
      lines.push(`${pkg}: ${ver}`)
    }
  }

  for (const group of info.env_groups) {
    lines.push("")
    lines.push(`--- ${group.group} ---`)
    for (const item of group.items) {
      const val = item.value === "" || item.value == null ? "(未设置)" : String(item.value)
      lines.push(`${item.env_var} = ${val}`)
    }
  }

  if (Object.keys(info.startup_env).length > 0) {
    lines.push("")
    lines.push("--- 启动环境变量 ---")
    for (const [key, val] of Object.entries(info.startup_env)) {
      lines.push(`${key} = ${val}`)
    }
  }

  lines.push("")
  lines.push("--- 前端信息 ---")
  lines.push(`User-Agent: ${navigator.userAgent}`)
  lines.push(`页面地址: ${window.location.origin}`)
  lines.push(`时间: ${new Date().toISOString()}`)

  return lines.join("\n")
}

export function AdvancedPanel() {
  const [copied, setCopied] = useState(false)
  const isAdmin = useAuthStore((state) => Boolean(state.user?.is_admin))

  const { data: systemInfo, isLoading } = useQuery<SystemInfoResponse>({
    queryKey: queryKeys.settings.systemInfo,
    queryFn: () => apiFetch<SystemInfoResponse>("/api/system-info"),
  })

  const handleCopy = useCallback(async () => {
    if (!systemInfo) return
    const text = formatSystemInfoText(systemInfo)
    if (!(await copyToClipboard(text))) return
    setCopied(true)
    toast.success("系统信息已复制到剪贴板")
    setTimeout(() => setCopied(false), 2000)
  }, [systemInfo])

  const systemInfoText = systemInfo ? formatSystemInfoText(systemInfo) : ""

  return (
    <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
      <div className="flex flex-wrap items-center gap-3"><VersionBadge inSettings /><SiteVisitsBadge inSettings /></div>
      <div className="space-y-2">
        <div className="text-[11px] font-medium tracking-wide text-muted-foreground">
          工具
        </div>
        {isAdmin ? <div className="flex items-center justify-between rounded-lg border border-border bg-card px-3 py-2">
          <div className="min-w-0">
            <div className="text-sm text-foreground">LLM 观测面板</div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              查看模型调用的详细日志和性能数据
            </div>
          </div>
          <a
            href="/settings/llm-obs"
            target="_blank"
            rel="noreferrer"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent"
          >
            <ExternalLink size={13} />
            打开
          </a>
        </div> : null}
      </div>

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <div className="text-[11px] font-medium tracking-wide text-muted-foreground">
            系统信息
          </div>
          <Button
            type="button"
            onClick={handleCopy}
            disabled={isLoading || !systemInfo}
            className="inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-xs font-medium text-foreground transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isLoading ? (
              <Loader2 size={13} className="animate-spin" />
            ) : copied ? (
              <Check size={13} />
            ) : (
              <Copy size={13} />
            )}
            {isLoading ? "加载中" : copied ? "已复制" : "复制"}
          </Button>
        </div>
        <div className="rounded-lg border border-border bg-card">
          {isLoading ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 size={16} className="animate-spin text-muted-foreground" />
            </div>
          ) : (
            <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all px-3 py-2 font-mono text-[11px] leading-5 text-muted-foreground">
              {systemInfoText}
            </pre>
          )}
        </div>
        <div className="text-xs text-muted-foreground">
          反馈问题时请附上以上信息，有助于排查原因
        </div>
      </div>
    </div>
  )
}

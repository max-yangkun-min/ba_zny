import { ArrowLeft, CircleAlert } from "lucide-react"
import { useLocation, useParams } from "wouter"
import { apiFetch } from "@/agent"
import { useMutation, useQuery } from "@tanstack/react-query"

export function RoamPage() {
  const { daemonId } = useParams<{ daemonId: string }>()
  const [, navigate] = useLocation()
  const status = useQuery({ queryKey: ["roam-status", daemonId], queryFn: () => apiFetch<Record<string, unknown>>(`/api/daemon/instances/${daemonId}/roam/status`), refetchInterval: 3000 })
  const start = useMutation({ mutationFn: () => apiFetch(`/api/daemon/instances/${daemonId}/roam/start`, { method: "POST" }), onSuccess: () => void status.refetch() })
  const errorText = status.error instanceof Error ? status.error.message : ""
  const oldDaemon = /409|daemon|版本|unknown method/i.test(errorText)
  // The proxy endpoint is not enabled until a Roam process is registered for
  // this daemon. Do not iframe `/roam/:id` itself: that would load Blade's SPA
  // recursively and appear as an empty Roam page.
  return (
    <div className="flex h-screen flex-col bg-[hsl(var(--background))]">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b px-3 text-xs">
        <button type="button" className="rounded p-1 hover:bg-muted" onClick={() => navigate("/settings")} aria-label="返回设置">
          <ArrowLeft size={15} />
        </button>
        <span>Roam</span>
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <div className="max-w-md space-y-2 text-center text-sm text-muted-foreground">
          <CircleAlert className="mx-auto" size={28} />
          <p>{oldDaemon ? "连接程序版本较旧，暂不支持 Roam。" : status.data?.installed ? "Roam 尚未启动。" : "这台电脑尚未安装 Roam。"}</p>
          <button type="button" className="rounded border px-3 py-1 text-xs hover:bg-muted disabled:opacity-50" onClick={() => start.mutate()} disabled={start.isPending || oldDaemon}>{start.isPending ? "正在准备…" : status.data?.installed ? "启动 Roam" : "安装并启动"}</button>
          {oldDaemon ? <p className="text-xs">请返回设置页，将这台电脑的连接程序升级到最新版本。</p> : null}
          {start.error instanceof Error ? <p className="text-xs text-destructive">{start.error.message}</p> : null}
          <p className="font-mono text-[10px] opacity-60">设备：{daemonId}</p>
        </div>
      </div>
    </div>
  )
}

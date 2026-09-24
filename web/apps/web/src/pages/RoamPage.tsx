import { ArrowLeft, CircleAlert } from "lucide-react"
import { useLocation, useParams } from "wouter"
import { apiFetch } from "@/agent"
import { Button } from "@blade-hq/ui/composites/button"
import { useConfirmDialog } from "@blade-hq/ui/composites/confirm-dialog"
import { useMutation, useQuery } from "@tanstack/react-query"
import { useEffect, useState } from "react"

export function RoamPage() {
  const { daemonId } = useParams<{ daemonId: string }>()
  const [, navigate] = useLocation()
  const status = useQuery({ queryKey: ["roam-status", daemonId], queryFn: () => apiFetch<Record<string, unknown>>(`/api/daemon/instances/${daemonId}/roam/status`), refetchInterval: (query) => {
    const value = query.state.data as Record<string, unknown> | undefined
    const state = (value?.data && typeof value.data === "object" ? value.data : value) as Record<string, unknown> | undefined
    return state?.running === true ? false : 3000
  } })
  const start = useMutation({ mutationFn: () => apiFetch(`/api/daemon/instances/${daemonId}/roam/${status.data?.installed ? "start" : "install"}`, { method: "POST" }), onSuccess: () => void status.refetch() })
  const roamState = (status.data?.data && typeof status.data.data === "object" ? status.data.data : status.data) as Record<string, unknown> | undefined
  const installed = roamState?.installed === true
  const running = roamState?.running === true
  const [step, setStep] = useState("")
  const { confirm, dialog: confirmDialog } = useConfirmDialog()
  useEffect(() => {
    if (!start.isPending) return
    setStep(installed ? "正在启动 Roam…" : "正在下载安装脚本…")
    const timer = window.setTimeout(() => setStep(installed ? "正在检测 Roam 服务…" : "正在安装 Roam…"), 1200)
    return () => window.clearTimeout(timer)
  }, [start.isPending, installed])
  const action = (name: string) => apiFetch(`/api/daemon/instances/${daemonId}/roam/${name}`, { method: "POST" })
  const stop = useMutation({ mutationFn: () => action("stop"), onSuccess: () => void status.refetch() })
  const uninstall = useMutation({ mutationFn: () => action("uninstall"), onSuccess: () => void status.refetch() })
  // Roam 跑在被选中的那台电脑上，监听 0.0.0.0，浏览器直接连它的局域网地址——
  // 中间没有 Blade 的代理，所以两台电脑必须在同一个局域网里。地址由状态接口给出，
  // 前端不要自己拼 127.0.0.1：那是"当前这台电脑"，多数时候并不是跑 Roam 的那台。
  const roamUrl = typeof roamState?.url === "string" ? roamState.url : ""
  const actionError = [stop.error, uninstall.error].find((error) => error instanceof Error) as Error | undefined
  return (
    <div className="flex h-screen flex-col bg-background">
      <div className="flex h-10 shrink-0 items-center gap-2 border-b px-3 text-xs">
        <button type="button" className="rounded p-1 hover:bg-muted" onClick={() => navigate("/settings")} aria-label="返回设置">
          <ArrowLeft size={15} />
        </button>
        <img src="/images/roam-logo.svg" alt="Roam" className="h-5 w-5" />
        <span>Roam</span>
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <div className="max-w-md space-y-2 text-center text-sm text-muted-foreground">
          <CircleAlert className="mx-auto" size={28} />
          <p>{running ? "Roam 已启动。" : installed ? "Roam 尚未启动。" : "这台电脑尚未安装 Roam。"}</p>
          {installed && roamState?.version ? <p className="text-xs text-muted-foreground">版本：{String(roamState.version)}</p> : null}
          {running && roamUrl ? <p className="font-mono text-[10px] text-muted-foreground">地址：{roamUrl}</p> : null}
          {running ? <div className="flex items-center gap-2"><Button type="button" className="rounded-lg bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground shadow-sm hover:opacity-90" onClick={() => window.open(roamUrl, "roam-local")}>进入 Roam</Button><Button type="button" className="rounded-lg border px-3 py-1.5 text-xs hover:bg-muted" onClick={() => stop.mutate()}>停止</Button></div> : null}
          {!running ? <Button type="button" className="rounded border px-3 py-1 text-xs hover:bg-muted disabled:opacity-50" onClick={() => start.mutate()} disabled={start.isPending}>{start.isPending ? (step || "正在准备…") : installed ? "启动 Roam" : "安装并启动"}</Button> : null}
          {installed ? <Button type="button" className="mt-2 rounded-lg px-3 py-1.5 text-xs text-destructive hover:bg-destructive/10" onClick={async () => { if (await confirm({ title: "确定卸载 Roam 并删除其数据吗？", confirmText: "卸载", destructive: true })) uninstall.mutate() }}>卸载 Roam</Button> : null}
          {start.error instanceof Error ? <p className="text-xs text-destructive">{start.error.message}</p> : null}
          {actionError ? <p className="text-xs text-destructive">{actionError.message}</p> : null}
          <p className="font-mono text-[10px] opacity-60">设备：{daemonId}</p>
        </div>
      </div>
      {confirmDialog}
    </div>
  )
}

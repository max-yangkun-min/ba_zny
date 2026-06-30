import { Bookmark, Check, Loader2, X } from "lucide-react"
import { useQuery } from "@tanstack/react-query"
import { useState } from "react"
import { apiFetchResponse } from "@blade-hq/agent-kit/react"

type SolutionRegisterDialogProps = {
  sessionId: string
  onClose: () => void
}

type SolutionInfo = {
  solution_id?: string
  solution_name?: string
  solution_version?: string
}

export function SolutionRegisterDialog({ sessionId, onClose }: SolutionRegisterDialogProps) {
  const [registering, setRegistering] = useState(false)
  const [result, setResult] = useState<{ success: boolean; message: string } | null>(null)

  // 拉 solution.yaml 的 name/id/version 展示给用户确认
  const { data: info } = useQuery({
    queryKey: ["sessions", sessionId, "solution-info"],
    queryFn: async () => {
      const res = await apiFetchResponse(
        `/api/sessions/${encodeURIComponent(sessionId)}/solution-info`,
      )
      if (!res.ok) throw new Error("读取方案信息失败")
      return (await res.json()) as SolutionInfo
    },
  })

  const handleRegister = async () => {
    setRegistering(true)
    setResult(null)
    try {
      const res = await apiFetchResponse(
        `/api/sessions/${encodeURIComponent(sessionId)}/solution-register`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
      )
      const data = await res.json()
      if (!res.ok) throw new Error(data.detail || "注册失败")
      setResult({ success: true, message: data.message || "注册成功" })
    } catch (error) {
      setResult({
        success: false,
        message: error instanceof Error ? error.message : "注册失败",
      })
    } finally {
      setRegistering(false)
    }
  }

  const displayName = info?.solution_name || info?.solution_id || "未命名方案"

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onClick={onClose}
      onKeyDown={(e) => { if (e.key === "Escape") onClose() }}
    >
      <div
        className="w-full max-w-md rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-5 py-4">
          <h3 className="text-base font-semibold text-[hsl(var(--foreground))]">注册到本地</h3>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
          >
            <X size={16} />
          </button>
        </div>

        <div className="px-5 py-4 space-y-4">
          <div className="rounded-md bg-[hsl(var(--muted))/0.5] px-4 py-3">
            <p className="text-sm text-[hsl(var(--foreground))]">
              将 <span className="font-semibold">{displayName}</span> 注册到本地后，
              即可在 <code className="rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 text-xs">/solutions</code> 页面中看到并使用。
            </p>
          </div>

          {info && (
            <div className="space-y-1 text-sm text-[hsl(var(--muted-foreground))]">
              <div className="flex justify-between">
                <span>名称</span>
                <span className="text-[hsl(var(--foreground))]">{info.solution_name || "-"}</span>
              </div>
              <div className="flex justify-between">
                <span>ID</span>
                <span className="text-[hsl(var(--foreground))]">{info.solution_id || "-"}</span>
              </div>
              <div className="flex justify-between">
                <span>版本</span>
                <span className="text-[hsl(var(--foreground))]">{info.solution_version || "-"}</span>
              </div>
            </div>
          )}

          {result && (
            <div className={`rounded-md px-3 py-2 text-sm ${
              result.success
                ? "bg-emerald-500/10 text-emerald-400"
                : "bg-red-500/10 text-red-400"
            }`}>
              {result.success && <Check size={14} className="inline mr-1" />}
              {result.message}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-[hsl(var(--border))] px-5 py-4">
          <button
            type="button"
            onClick={onClose}
            disabled={registering}
            className="rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-sm text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
          >
            关闭
          </button>
          {!result?.success && (
            <button
              type="button"
              onClick={handleRegister}
              disabled={registering}
              className="flex items-center gap-1.5 rounded-md bg-emerald-500 px-3 py-1.5 text-sm text-white transition-colors hover:bg-emerald-600 disabled:opacity-50"
            >
              {registering ? <Loader2 size={14} className="animate-spin" /> : <Bookmark size={14} />}
              {registering ? "注册中..." : "确认注册"}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

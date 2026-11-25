import { apiFetch } from "@/agent"
import { queryKeys } from "@/lib/query-keys"
import { Button } from "@blade-hq/ui/composites/button"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2 } from "lucide-react"
import { useEffect, useState } from "react"
import { toast } from "sonner"
import { InlineLoading } from "./runtime-shared"
import { UserSessionLimits } from "./UserSessionLimits"

// Matches the server bound; the runner reads the value as a 32-bit integer.
const MAX_SESSION_LIMIT = 2 ** 31 - 1

interface SandboxLimits {
  max_active_sessions_per_user: number
}

export function SandboxLimitsPanel() {
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState<SandboxLimits | null>(null)

  const limitsQuery = useQuery({
    queryKey: queryKeys.computers.sandboxLimits,
    queryFn: () => apiFetch<SandboxLimits>("/api/admin/sandbox-limits"),
  })

  useEffect(() => {
    if (limitsQuery.data && draft === null) {
      setDraft({ max_active_sessions_per_user: limitsQuery.data.max_active_sessions_per_user })
    }
  }, [limitsQuery.data, draft])

  const saveMutation = useMutation({
    mutationFn: (values: SandboxLimits) =>
      apiFetch<SandboxLimits>("/api/admin/sandbox-limits", {
        method: "PUT",
        body: JSON.stringify(values),
        headers: { "Content-Type": "application/json" },
      }),
    onSuccess: (data) => {
      setDraft({ max_active_sessions_per_user: data.max_active_sessions_per_user })
      void queryClient.invalidateQueries({ queryKey: queryKeys.computers.sandboxLimits })
      toast.success("已保存，新上限对之后开始的会话生效")
    },
    onError: (error: Error) => toast.error(error.message || "保存失败"),
  })

  const update = (patch: Partial<SandboxLimits>) =>
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev))

  return (
    <div className="grid items-start gap-4 xl:grid-cols-2">
      <div className="space-y-3 rounded-xl border border-border bg-card p-4">
      <div>
        <div className="flex items-center gap-2">
          <div className="text-xs font-medium text-foreground">会话并发限制</div>
          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
            仅管理员可见
          </span>
        </div>
        <div className="mt-1 text-[11px] leading-4 text-muted-foreground">
          设置每位用户可同时执行的会话数量。云电脑资源由沙盒管理统一设置，可配置项和生效状态以沙盒管理页面为准。
        </div>
      </div>

      {limitsQuery.isLoading || draft === null ? (
        <InlineLoading label="加载会话并发设置" />
      ) : (
        <>
          <LimitField
            label="每用户同时执行的会话上限"
            hint="只计算正在执行的会话，等待回答或确认不计入；调低上限不会停止已有任务"
            value={String(draft.max_active_sessions_per_user)}
            onChange={(v) => update({ max_active_sessions_per_user: Number(v) || 0 })}
            placeholder="16"
            max={MAX_SESSION_LIMIT}
            type="number"
          />

          <div className="flex items-center justify-between">
            <div className="text-[11px] text-muted-foreground">
              保存后对后续启动的会话生效，不会停止正在执行的任务。
            </div>
            <Button
              type="button"
              onClick={() => saveMutation.mutate(draft)}
              disabled={
                saveMutation.isPending ||
                !Number.isInteger(draft.max_active_sessions_per_user) ||
                draft.max_active_sessions_per_user < 1 ||
                draft.max_active_sessions_per_user > MAX_SESSION_LIMIT
              }
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
            >
              {saveMutation.isPending ? <Loader2 size={13} className="animate-spin" /> : null}
              保存
            </Button>
          </div>
        </>
      )}
      </div>

      {limitsQuery.data ? (
        <UserSessionLimits platformLimit={limitsQuery.data.max_active_sessions_per_user} />
      ) : null}
    </div>
  )
}

function LimitField({
  label,
  hint,
  value,
  onChange,
  placeholder,
  type = "text",
  max,
}: {
  label: string
  hint: string
  value: string
  onChange: (value: string) => void
  placeholder: string
  type?: "text" | "number"
  max?: number
}) {
  return (
    <label className="space-y-1">
      <div className="text-[11px] text-foreground">{label}</div>
      <input
        type={type}
        value={value}
        max={max}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        className="block w-full max-w-36 rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground outline-none focus:border-ring"
      />
      <div className="text-[10px] text-muted-foreground">{hint}</div>
    </label>
  )
}

import { apiFetch } from "@/agent"
import { queryKeys } from "@/lib/query-keys"
import { Button } from "@blade-hq/ui/composites/button"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2 } from "lucide-react"
import { useEffect, useState } from "react"
import { toast } from "sonner"
import { InlineLoading } from "./runtime-shared"

interface SandboxLimits {
  max_active_sessions_per_user: number
  persistent_mem_limit: string
  persistent_storage_size: string
  temp_mem_limit: string
  temp_storage_size: string
  cpu_limit_max_cores: number
  pids_limit: number
}

interface SandboxLimitsResponse extends SandboxLimits {
  // IO is configured by host operators; saving this form must not overwrite it.
  io_limits?: unknown
  cpu_cores_range: [number, number]
  pids_range: [number, number]
}

/** Platform sandbox limits shown only from the administrator page. */
export function SandboxLimitsPanel() {
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState<SandboxLimits | null>(null)

  const limitsQuery = useQuery({
    queryKey: queryKeys.computers.sandboxLimits,
    queryFn: () => apiFetch<SandboxLimitsResponse>("/api/admin/sandbox-limits"),
  })

  // 服务端返回的值是编辑框的初值；之后由本地草稿接管，不然每次后台刷新都会把
  // 管理员正在输入的内容冲掉。
  useEffect(() => {
    if (limitsQuery.data && draft === null) {
      const { cpu_cores_range: _c, pids_range: _p, io_limits: _io, ...values } = limitsQuery.data
      setDraft(values)
    }
  }, [limitsQuery.data, draft])

  const saveMutation = useMutation({
    mutationFn: (values: SandboxLimits) =>
      apiFetch<SandboxLimitsResponse>("/api/admin/sandbox-limits", {
        method: "PUT",
        body: JSON.stringify(values),
        headers: { "Content-Type": "application/json" },
      }),
    onSuccess: (data) => {
      const { cpu_cores_range: _c, pids_range: _p, io_limits: _io, ...values } = data
      setDraft(values)
      void queryClient.invalidateQueries({ queryKey: queryKeys.computers.sandboxLimits })
      toast.success("已保存，会话上限对后续启动立即生效")
    },
    onError: (error: Error) => toast.error(error.message || "保存失败"),
  })

  const cpuRange = limitsQuery.data?.cpu_cores_range ?? [1, 64]
  const pidsRange = limitsQuery.data?.pids_range ?? [128, 16384]

  const update = (patch: Partial<SandboxLimits>) =>
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev))

  return (
    <div className="space-y-3 rounded-xl border border-border bg-card p-4">
      <div>
        <div className="flex items-center gap-2">
          <div className="text-xs font-medium text-foreground">会话与运行资源限制</div>
          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
            仅管理员可见
          </span>
        </div>
        <div className="mt-1 text-[11px] leading-4 text-muted-foreground">
          设置每位用户可同时执行的会话数量，以及单个沙盒的资源上限，避免个别任务占满机器。
        </div>
      </div>

      {limitsQuery.isLoading || draft === null ? (
        <InlineLoading label="加载资源限制" />
      ) : (
        <>
          <LimitField
            label="每用户同时执行的会话上限"
            hint="只计算正在执行的会话，等待回答或确认不计入；调低上限不会停止已有任务"
            value={String(draft.max_active_sessions_per_user)}
            onChange={(v) => update({ max_active_sessions_per_user: Number(v) || 0 })}
            placeholder="16"
            type="number"
          />
          <div className="grid grid-cols-2 gap-3">
            <LimitField
              label="常驻沙盒内存上限"
              hint="用户电脑，跨会话保留"
              value={draft.persistent_mem_limit}
              onChange={(v) => update({ persistent_mem_limit: v })}
              placeholder="8g"
            />
            <LimitField
              label="常驻沙盒磁盘上限"
              hint="仅部分机器支持，不支持时自动忽略"
              value={draft.persistent_storage_size}
              onChange={(v) => update({ persistent_storage_size: v })}
              placeholder="8G"
            />
            <LimitField
              label="临时沙盒内存上限"
              hint="随会话销毁"
              value={draft.temp_mem_limit}
              onChange={(v) => update({ temp_mem_limit: v })}
              placeholder="768m"
            />
            <LimitField
              label="临时沙盒磁盘上限"
              hint="仅部分机器支持，不支持时自动忽略"
              value={draft.temp_storage_size}
              onChange={(v) => update({ temp_storage_size: v })}
              placeholder="5G"
            />
            <LimitField
              label="CPU 上限（核）"
              hint={`${cpuRange[0]}–${cpuRange[1]}，同时不超过机器核数的一半`}
              value={String(draft.cpu_limit_max_cores)}
              onChange={(v) => update({ cpu_limit_max_cores: Number(v) || 0 })}
              placeholder="4"
              type="number"
            />
            <LimitField
              label="进程数上限"
              hint={`${pidsRange[0]}–${pidsRange[1]}`}
              value={String(draft.pids_limit)}
              onChange={(v) => update({ pids_limit: Number(v) || 0 })}
              placeholder="2048"
              type="number"
            />
          </div>

          <div className="flex items-center justify-between">
            <div className="text-[11px] text-muted-foreground">
              新建的沙盒立即生效，已有沙盒下次使用时自动跟上，无需重启。
            </div>
            <Button
              type="button"
              onClick={() => saveMutation.mutate(draft)}
              disabled={saveMutation.isPending}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
            >
              {saveMutation.isPending ? <Loader2 size={13} className="animate-spin" /> : null}
              保存
            </Button>
          </div>
        </>
      )}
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
}: {
  label: string
  hint: string
  value: string
  onChange: (value: string) => void
  placeholder: string
  type?: "text" | "number"
}) {
  return (
    <label className="space-y-1">
      <div className="text-[11px] text-foreground">{label}</div>
      <input
        type={type}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground outline-none focus:border-ring"
      />
      <div className="text-[10px] text-muted-foreground">{hint}</div>
    </label>
  )
}

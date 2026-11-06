import { apiFetch } from "@/agent"
import { queryKeys } from "@/lib/query-keys"
import { Button } from "@blade-hq/ui/composites/button"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2, Trash2 } from "lucide-react"
import { useState } from "react"
import { toast } from "sonner"
import { InlineLoading } from "./runtime-shared"
import { UserPicker } from "./UserPicker"

interface UserLimitRule {
  user_id: string
  max_active_sessions_per_user: number | null
  effective_max_active_sessions_per_user: number
  display_name?: string | null
  username?: string | null
}

interface UserLimitRules {
  items: Array<Omit<UserLimitRule, "effective_max_active_sessions_per_user">>
}

interface UserLimitRuleRow {
  user_id: string
  max_active_sessions_per_user: number | null
  display_name?: string | null
  username?: string | null
}

// The runner parses the stored value as a 32-bit integer, so a larger number
// would save successfully while admission ignored it.
const MAX_LIMIT = 2 ** 31 - 1

export function UserSessionLimits({
  platformLimit,
}: {
  platformLimit: number
}) {
  const queryClient = useQueryClient()
  const [selected, setSelected] = useState<string | null>(null)
  const [draft, setDraft] = useState("")

  const rulesQuery = useQuery({
    queryKey: queryKeys.computers.sandboxUserLimits,
    queryFn: () => apiFetch<UserLimitRules>("/api/admin/sandbox-limits/users"),
  })

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.computers.sandboxUserLimits })
    void queryClient.invalidateQueries({ queryKey: queryKeys.computers.sandboxLimits })
    // The directory excludes users that already have a rule, so its cached pages
    // still offer the user just configured (and hide the one just cleared).
    // Refreshing only the rule list would let the same account be picked twice.
    void queryClient.invalidateQueries({ queryKey: queryKeys.computers.sandboxUserDirectory })
  }

  const saveMutation = useMutation({
    mutationFn: ({ userId, limit }: { userId: string; limit: number | null }) =>
      apiFetch<UserLimitRule>(`/api/admin/sandbox-limits/users/${encodeURIComponent(userId)}`, {
        method: "PUT",
        body: JSON.stringify({ max_active_sessions_per_user: limit }),
        headers: { "Content-Type": "application/json" },
      }),
    onSuccess: (data) => {
      setSelected(null)
      setDraft("")
      invalidate()
      toast.success(
        data.max_active_sessions_per_user === null
          ? "已改为跟随全局上限"
          : `已设为 ${data.max_active_sessions_per_user} 个会话`,
      )
    },
    onError: (error: Error) => toast.error(error.message || "保存失败"),
  })

  const rules = rulesQuery.data?.items ?? []
  // The server resolves the name for each rule id, so this never depends on a
  // directory page that may not list the user.
  const nameFor = (rule: UserLimitRuleRow) => rule.display_name?.trim() || rule.user_id
  const draftValue = Number(draft)
  // Without the current rules the panel cannot tell an unused user from one that
  // already has a rule, so writing here could silently overwrite an existing
  // limit. Keep writes disabled until the list loads.
  const rulesReady = rulesQuery.isSuccess
  const canSave =
    rulesReady &&
    selected !== null &&
    Number.isInteger(draftValue) &&
    draftValue >= 1 &&
    draftValue <= MAX_LIMIT

  return (
    <div className="space-y-3 rounded-xl border border-border bg-card p-4">
      <div>
        <div className="flex items-center gap-2">
          <div className="text-xs font-medium text-foreground">单人上限</div>
          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
            优先级高于全局
          </span>
        </div>
        <div className="mt-1 text-[11px] leading-4 text-muted-foreground">
          给个别用户单独设置上限。设过单人上限的用户按自己的值执行，其他人继续使用全局的{" "}
          {platformLimit} 个会话。
        </div>
      </div>

      <div className="space-y-2">
        <UserPicker value={selected} onChange={setSelected} />
        <div className="flex items-center gap-2">
          <input
            type="number"
            min={1}
            max={MAX_LIMIT}
            value={draft}
            placeholder={`例如 ${platformLimit}`}
            onChange={(e) => setDraft(e.target.value)}
            className="w-24 rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground outline-none focus:border-ring"
          />
          <Button
            type="button"
            onClick={() => selected && saveMutation.mutate({ userId: selected, limit: draftValue })}
            disabled={!canSave || saveMutation.isPending}
            className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {saveMutation.isPending ? <Loader2 size={13} className="animate-spin" /> : null}
            添加
          </Button>
        </div>
      </div>

      {rulesQuery.isLoading ? (
        <InlineLoading label="加载单人上限" />
      ) : rulesQuery.isError ? (
        <div className="flex items-center justify-between gap-2 rounded-md border border-border px-2.5 py-1.5">
          <span className="text-[11px] text-muted-foreground">
            单人上限读取失败，暂时无法修改
          </span>
          <button
            type="button"
            onClick={() => void rulesQuery.refetch()}
            className="shrink-0 rounded-md border border-border px-2 py-0.5 text-[11px] text-foreground hover:bg-muted"
          >
            重试
          </button>
        </div>
      ) : rules.length === 0 ? (
        <div className="text-[11px] text-muted-foreground">还没有单人上限，所有用户都按全局设置执行。</div>
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border">
          {rules.map((rule) => (
            <li key={rule.user_id} className="flex items-center justify-between gap-2 px-2.5 py-1.5">
              <div className="min-w-0">
                <div className="truncate text-xs text-foreground">{nameFor(rule)}</div>
                {rule.username && rule.username !== nameFor(rule) ? (
                  <div className="truncate text-[10px] text-muted-foreground">{rule.username}</div>
                ) : null}
                <div className="text-[10px] text-muted-foreground">
                  {rule.max_active_sessions_per_user === null
                    ? "配置无效，当前跟随全局"
                    : `${rule.max_active_sessions_per_user} 个会话`}
                </div>
              </div>
              <button
                type="button"
                title="清除单人上限，改为跟随全局"
                onClick={() => saveMutation.mutate({ userId: rule.user_id, limit: null })}
                disabled={saveMutation.isPending}
                className="shrink-0 rounded-md p-1 text-muted-foreground hover:text-foreground disabled:opacity-50"
              >
                <Trash2 size={13} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

import { skillsApi } from "@agent/core"
import { useQueries, useQuery } from "@tanstack/react-query"
import { Loader2, Play } from "lucide-react"
import { useLocation } from "wouter"

/**
 * v2 入口：用户直接打开 `/ship-attack`（无 ?skill= 参数、无 activeSession）
 * 时展示的 skill 选择页。选一个 skill 就把 URL 切到 `/ship-attack?skill=xxx`，
 * 后续 lazy create 的 session 就会绑定到这个 skill。
 *
 * 过滤原则：只展示 stages 非空的 skill —— ship-attack 的骨架依赖 stages，
 * 没声明 stages 的 skill 在这里点击后进去也只是空页面。
 */
export function SkillPicker() {
  const [, setLocation] = useLocation()

  const listQuery = useQuery({
    queryKey: ["ship-attack-skill-picker", "list"],
    queryFn: ({ signal }) => skillsApi.listSkills({ signal }),
  })
  const skillSummaries = listQuery.data ?? []

  // 为了过滤 stages，需要每个 skill 的 detail。batch 拉，缓存和
  // SkillBrowser/useSessionSkillMeta 共用 ["skill-detail", id] queryKey
  const detailQueries = useQueries({
    queries: skillSummaries.map((s) => ({
      queryKey: ["skill-detail", s.skill_id],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        skillsApi.getSkill(s.skill_id, { signal }),
    })),
  })

  const detailsReady = detailQueries.every((q) => !q.isLoading)
  const shipAttackSkills = detailQueries
    .map((q) => q.data)
    .filter((d): d is NonNullable<typeof d> => d != null && (d.stages?.length ?? 0) > 0)

  if (listQuery.isLoading || !detailsReady) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
        <Loader2 size={16} className="animate-spin" />
      </div>
    )
  }

  if (shipAttackSkills.length === 0) {
    return (
      <div className="flex h-full items-center justify-center px-8">
        <div className="max-w-xl rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.4)] p-6 text-sm leading-relaxed text-[hsl(var(--foreground))]">
          暂无支持 ship-attack 页面的 skill。请先在 `agent_env/skills/` 下为一个
          skill 的 SKILL.md frontmatter 声明 `stages` 字段，然后刷新本页。
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col items-center overflow-y-auto bg-[hsl(var(--background))] px-8 py-12">
      <div className="w-full max-w-2xl">
        <h1 className="text-xl font-semibold text-[hsl(var(--foreground))]">
          选择一个作战流程 skill
        </h1>
        <p className="mt-2 text-sm text-[hsl(var(--muted-foreground))]">
          ship-attack 页面的阶段/步骤/多方案并行等配置来自 skill 的 SKILL.md 声明。
          选择一个 skill 后，本会话的主 skill 就绑定到它，不再变更。
        </p>

        <div className="mt-6 flex flex-col gap-3">
          {shipAttackSkills.map((skill) => {
            const stepCount = skill.stages?.reduce((n, s) => n + s.steps.length, 0) ?? 0
            return (
              <button
                key={skill.skill_id}
                type="button"
                onClick={() =>
                  setLocation(`/ship-attack?skill=${encodeURIComponent(skill.skill_id)}`)
                }
                className="flex items-start gap-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 text-left transition-colors hover:border-[hsl(var(--ring))]"
              >
                <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]">
                  <Play size={13} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-[hsl(var(--foreground))]">
                    {skill.skill_id}
                  </div>
                  {skill.description && (
                    <div className="mt-1 line-clamp-2 text-xs text-[hsl(var(--muted-foreground))]">
                      {skill.description}
                    </div>
                  )}
                  <div className="mt-2 flex items-center gap-2 text-[10px] text-[hsl(var(--muted-foreground))]">
                    <span className="rounded-full bg-[hsl(var(--muted)/0.6)] px-2 py-0.5">
                      {skill.stages?.length ?? 0} 个阶段 · {stepCount} 个步骤
                    </span>
                    {(skill.parallel_modes?.length ?? 0) > 0 && (
                      <span className="rounded-full bg-[hsl(var(--muted)/0.6)] px-2 py-0.5">
                        {skill.parallel_modes!.length} 种并行模式
                      </span>
                    )}
                  </div>
                </div>
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}

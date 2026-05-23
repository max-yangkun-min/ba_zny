import { skillDisplayName, skillsApi, useSkills } from "@blade-hq/agent-kit/react"
import { useQuery } from "@tanstack/react-query"
import { Loader2, Play } from "lucide-react"
import { useMemo, useState } from "react"
import { Link } from "wouter"

export function SkillBrowser() {
  const { data: skills, loading: skillsLoading, error: skillsError } = useSkills()
  const [selectedSkillId, setSelectedSkillId] = useState<string | null>(null)
  const activeSkillId = useMemo(() => {
    if (selectedSkillId && skills.some((skill) => skill.skill_id === selectedSkillId)) {
      return selectedSkillId
    }
    return skills[0]?.skill_id ?? null
  }, [selectedSkillId, skills])
  const { data: activeSkill, isLoading: activeSkillLoading } = useQuery({
    queryKey: ["skill-detail", activeSkillId],
    queryFn: ({ signal }) => skillsApi.getSkill(activeSkillId!, { signal }),
    enabled: activeSkillId != null,
  })
  const loading = skillsLoading || (activeSkillId != null && activeSkillLoading && !activeSkill)

  if (loading && skills.length === 0) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
        <Loader2 size={16} className="animate-spin" />
      </div>
    )
  }

  if (skills.length === 0) {
    return (
      <div className="flex h-full items-center justify-center px-4 text-sm text-[hsl(var(--muted-foreground))]">
        <p>{skillsError ? `加载失败: ${skillsError.message}` : "未找到技能"}</p>
      </div>
    )
  }

  return (
    <div className="grid h-full min-h-0 grid-cols-[180px_minmax(0,1fr)]">
      <div className="overflow-y-auto border-r border-[hsl(var(--border))] p-2">
        <div className="flex flex-col gap-1">
          {skills.map((skill) => (
            <button
              key={skill.skill_id}
              type="button"
              onClick={() => setSelectedSkillId(skill.skill_id)}
              className={`rounded-lg border px-2 py-2 text-left transition-colors ${
                activeSkill?.skill_id === skill.skill_id
                  ? "border-[hsl(var(--ring))] bg-[hsl(var(--accent))]"
                  : "border-transparent hover:border-[hsl(var(--border))] hover:bg-[hsl(var(--accent))]"
              }`}
            >
              <div className="text-xs font-medium text-[hsl(var(--foreground))]">
                {skillDisplayName(skill)}
              </div>
              <div className="mt-1 line-clamp-2 text-[10px] text-[hsl(var(--muted-foreground))]">
                {skill.description || "暂无描述"}
              </div>
            </button>
          ))}
        </div>
      </div>
      <div className="overflow-y-auto px-3 py-3">
        {activeSkill && (
          <div className="space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <h3 className="text-sm font-semibold text-[hsl(var(--foreground))]">
                  {skillDisplayName(activeSkill)}
                </h3>
                <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                  {activeSkill.description || "暂无描述"}
                </p>
              </div>
              {/* v2：只有声明了 stages 的 skill 才支持 ship-attack 页面；
                  点击跳到 /ship-attack?skill=xxx，进入后发第一条消息时 lazy
                  create 一个绑定了这个 skill 的 session */}
              {(activeSkill.stages?.length ?? 0) > 0 && (
                <Link
                  href={`/ship-attack?skill=${encodeURIComponent(activeSkill.skill_id)}`}
                  className="flex shrink-0 items-center gap-1 rounded-md bg-[hsl(var(--primary))] px-2.5 py-1 text-[11px] text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90"
                >
                  <Play size={11} />
                  <span>在 ship-attack 中新建会话</span>
                </Link>
              )}
            </div>
            <div className="flex flex-wrap gap-2 text-[10px] text-[hsl(var(--muted-foreground))]">
              <span className="rounded-full bg-[hsl(var(--accent))] px-2 py-1">
                {activeSkill.local ? "本地" : "远程"}
              </span>
              {activeSkill.references.map((ref) => (
                <span key={ref} className="rounded-full bg-[hsl(var(--accent))] px-2 py-1">
                  {ref}
                </span>
              ))}
            </div>
            <pre className="overflow-x-auto whitespace-pre-wrap rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3 text-xs text-[hsl(var(--foreground))]">
              {activeSkill.content}
            </pre>
          </div>
        )}
      </div>
    </div>
  )
}

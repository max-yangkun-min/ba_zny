import { skillsApi } from "@agent/core"
import type { SkillDetail, SkillSummary } from "@agent/core"
import { Loader2 } from "lucide-react"
import { useEffect, useState } from "react"

export function SkillBrowser() {
  const [skills, setSkills] = useState<SkillSummary[]>([])
  const [activeSkill, setActiveSkill] = useState<SkillDetail | null>(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    setLoading(true)
    skillsApi
      .listSkills()
      .then((items) => {
        setSkills(items)
        if (items[0]) {
          return skillsApi.getSkill(items[0].name).then(setActiveSkill)
        }
        return null
      })
      .finally(() => setLoading(false))
  }, [])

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
        <p>No skills found.</p>
      </div>
    )
  }

  return (
    <div className="grid h-full min-h-0 grid-cols-[180px_minmax(0,1fr)]">
      <div className="overflow-y-auto border-r border-[hsl(var(--border))] p-2">
        <div className="flex flex-col gap-1">
          {skills.map((skill) => (
            <button
              key={skill.name}
              type="button"
              onClick={async () => setActiveSkill(await skillsApi.getSkill(skill.name))}
              className={`rounded-lg border px-2 py-2 text-left transition-colors ${
                activeSkill?.name === skill.name
                  ? "border-[hsl(var(--ring))] bg-[hsl(var(--accent))]"
                  : "border-transparent hover:border-[hsl(var(--border))] hover:bg-[hsl(var(--accent))]"
              }`}
            >
              <div className="text-xs font-medium text-[hsl(var(--foreground))]">{skill.name}</div>
              <div className="mt-1 line-clamp-2 text-[10px] text-[hsl(var(--muted-foreground))]">
                {skill.description || "No description"}
              </div>
            </button>
          ))}
        </div>
      </div>
      <div className="overflow-y-auto px-3 py-3">
        {activeSkill && (
          <div className="space-y-3">
            <div>
              <h3 className="text-sm font-semibold text-[hsl(var(--foreground))]">
                {activeSkill.name}
              </h3>
              <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                {activeSkill.description || "No description"}
              </p>
            </div>
            <div className="flex flex-wrap gap-2 text-[10px] text-[hsl(var(--muted-foreground))]">
              <span className="rounded-full bg-[hsl(var(--accent))] px-2 py-1">
                {activeSkill.local ? "local" : "remote"}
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

import { useQuery } from "@tanstack/react-query"
import type { PackManifest, UnitPatch } from "@blade-hq/agent-client"
import { listStoreSkills } from "@/agent/api/skills"
import { UnitHomeCasePicker } from "./UnitHomeCasePicker"
import { HomeSuggestionPicker } from "../home/HomeSuggestionPicker"

export function UnitHomePanel({ settings, update, busy }: {
  settings: PackManifest
  update: (patch: UnitPatch) => void
  busy: boolean
}) {
  const home = settings.home ?? { content: "scenarios" }
  const catalog = useQuery({
    queryKey: ["unit-featured-skill-catalog"],
    queryFn: async ({ signal }) => {
      const result = await listStoreSkills({ signal })
      if (!result.ok) throw new Error("精选技能暂不可用")
      return result.skills.filter((skill) => skill.is_preset)
    },
    enabled: home.content === "skills",
  })
  return <fieldset disabled={busy} className="space-y-4">
    <legend className="mb-3 font-medium">输入框下方显示</legend>
    <div className="flex flex-wrap gap-4">
      {([["scenarios", "场景"], ["skills", "技能"], ["cases", "案例"]] as const).map(([content, label]) =>
        <label key={content} className="flex items-center gap-2 text-sm">
          <input type="radio" name="home-content" checked={home.content === content}
            onChange={() => update({ home: { ...home, content } })} />
          {label}
        </label>,
      )}
    </div>
    {home.content === "skills" && <div className="space-y-2">
      <p className="text-sm">精选技能（最多 12 个）</p>
      {catalog.isPending ? <p className="text-sm text-muted-foreground">正在加载精选技能</p> :
        catalog.isError ? <p role="alert" className="text-sm text-destructive">精选技能暂不可用</p> :
          <HomeSuggestionPicker items={catalog.data.map((skill) => ({ id: skill.id, name: skill.display_name?.trim() || skill.name }))}
            selected={home.featured_skills ?? []} onChange={(featured_skills) => update({ home: { ...home, featured_skills } })} />}
    </div>}
    {home.content === "cases" && <UnitHomeCasePicker selected={home.cases ?? []} onChange={(cases) => update({ home: { ...home, cases } })} />}
  </fieldset>
}

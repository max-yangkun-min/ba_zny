import type { QuickScenario } from "@/agent"
import { useSkillIdFilter } from "@/agent/hooks/use-skills"
import { SquarePen, Trash2 } from "lucide-react"
import { ICON_BY_VALUE, scenarioEntranceStyle } from "./scenario-config"

export function CustomScenarioCard({
  scenario,
  entranceIndex,
  onSelect,
  onDelete,
  onEdit,
  deleting,
}: {
  scenario: QuickScenario
  entranceIndex: number
  onSelect: (scenario: QuickScenario) => void
  onDelete: (scenarioId: number, scenarioName: string) => void
  onEdit: (scenario: QuickScenario) => void
  deleting: boolean
}) {
  const filterSkillIds = useSkillIdFilter()
  const visibleScenarioSkills = filterSkillIds(scenario.skills)
  const Icon = ICON_BY_VALUE[scenario.icon]

  return (
    <div
      style={scenarioEntranceStyle(entranceIndex)}
      className="home-scenario-in group relative inline-flex"
    >
      <button
        type="button"
        onClick={() => onSelect(scenario)}
        className="flex h-[34px] items-center gap-1.5 rounded-xl border border-border px-3 transition-colors hover:bg-accent"
        title={visibleScenarioSkills.length > 0 ? `skills: ${visibleScenarioSkills.join(", ")}` : undefined}
      >
        {Icon ? (
          <Icon size={16} color="hsl(var(--muted-foreground))" aria-hidden="true" />
        ) : (
          <span className="inline-flex h-4 w-4 items-center justify-center text-sm" aria-hidden="true">
            {scenario.icon || "✨"}
          </span>
        )}
        <span className="text-[12px] font-medium text-muted-foreground">{scenario.name}</span>
      </button>

      <button
        type="button"
        onClick={() => onDelete(scenario.id, scenario.name)}
        disabled={deleting}
        title="删除该常用语"
        className="absolute -right-1 -top-1 inline-flex h-4 w-4 items-center justify-center rounded-full border border-border bg-background text-muted-foreground opacity-0 [@media(hover:none)]:opacity-100 transition-opacity hover:bg-accent focus-visible:opacity-100 group-hover:opacity-100 disabled:opacity-40"
      >
        <Trash2 size={10} aria-hidden="true" />
      </button>

      <button
        type="button"
        onClick={() => onEdit(scenario)}
        disabled={deleting}
        title="编辑该常用语"
        className="absolute -bottom-1 -right-1 inline-flex h-4 w-4 items-center justify-center rounded-full border border-border bg-background text-muted-foreground opacity-0 [@media(hover:none)]:opacity-100 transition-opacity hover:bg-accent focus-visible:opacity-100 group-hover:opacity-100 disabled:opacity-40"
      >
        <SquarePen size={10} aria-hidden="true" />
      </button>
    </div>
  )
}

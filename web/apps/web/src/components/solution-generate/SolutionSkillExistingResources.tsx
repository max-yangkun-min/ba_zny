import { Database } from "lucide-react"
import { useSolutionGenerateStore } from "../../stores/solution-generate-store"

type SkillExistingResourcesProps = {
  count: number
}

export function SolutionSkillExistingResources({ count }: SkillExistingResourcesProps) {
  const setResourceViewTab = useSolutionGenerateStore((s) => s.setResourceViewTab)

  if (count === 0) return null

  return (
    <div className="flex shrink-0 items-center gap-2 border-t border-[hsl(var(--border))] bg-[hsl(var(--muted))/0.5] px-3 py-2">
      <Database size={12} className="text-[hsl(var(--muted-foreground))]" />
      <span className="text-xs text-[hsl(var(--muted-foreground))]">
        {count} 个技能已引用
      </span>
      <button
        type="button"
        onClick={() => setResourceViewTab("referenced")}
        className="ml-auto text-xs text-[hsl(var(--primary))] transition-colors hover:text-[hsl(var(--primary))/80]"
      >
        管理技能
      </button>
    </div>
  )
}

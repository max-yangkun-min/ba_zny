import { useSessionSkillMeta } from "../hooks/use-session-skill-meta"
import { useShipAttackStore } from "../store"
import { StageStepsDropdown } from "./StageStepsDropdown"
import { type StageGroup, useStageGroups } from "./use-stage-groups"

/**
 * Compact 版阶段进度条，用于 FullscreenChatView 顶部。
 *
 * ship-attack v2 PR4：与 `StageStepBar` 共享 store 的 `expandedStageId` 状态，
 * 交互行为完全一致（R1.6）：默认收起、点击展开对应阶段步骤下拉、单开单收。
 * 只是视觉更紧凑。
 */
export function StageStepBarCompact() {
  const { snapshot } = useSessionSkillMeta()
  const steps = useShipAttackStore((s) => s.steps)
  const expandedStageId = useShipAttackStore((s) => s.expandedStageId)
  const toggleStage = useShipAttackStore((s) => s.toggleStage)

  const stageGroups = useStageGroups(steps, snapshot?.stages)

  if (!stageGroups || stageGroups.length === 0) {
    return null
  }

  const expandedStage =
    expandedStageId != null ? stageGroups.find((g) => g.id === expandedStageId) : null

  return (
    <div className="flex flex-col gap-1 border-b border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-1.5">
      <div className="flex items-center gap-2 overflow-x-auto scrollbar-none">
        {stageGroups.map((group: StageGroup) => {
          const isExpanded = expandedStageId === group.id
          return (
            <button
              key={group.id}
              type="button"
              onClick={() => toggleStage(group.id)}
              data-expanded={isExpanded}
              aria-expanded={isExpanded}
              className={`shrink-0 rounded-md px-2 py-0.5 text-[10px] font-semibold transition-colors ${
                isExpanded
                  ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                  : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
              }`}
            >
              {group.name}
            </button>
          )
        })}
      </div>
      {expandedStage && <StageStepsDropdown stage={expandedStage} compact />}
    </div>
  )
}

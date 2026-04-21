import { useSessionSkillMeta } from "../hooks/use-session-skill-meta"
import { useShipAttackStore } from "../store"
import { StepPill } from "./StepPill"
import { type StageGroup, useStageGroups } from "./use-stage-groups"

/**
 * Compact（紧凑）版本的阶段+步骤进度条，用于 FullscreenChatView 顶部。
 *
 * 与 `StageStepBar` 共享 `useStageGroups` 和 `StepPill`（compact=true），
 * 只是视觉更紧凑（单行、更小字号）、不显示阶段详情比例。
 */
export function StageStepBarCompact() {
  const { snapshot } = useSessionSkillMeta()
  const steps = useShipAttackStore((s) => s.steps)
  const selectedStepIndex = useShipAttackStore((s) => s.selectedStepIndex)
  const selectedStageId = useShipAttackStore((s) => s.selectedStageId)
  const selectStep = useShipAttackStore((s) => s.selectStep)
  const selectStage = useShipAttackStore((s) => s.selectStage)
  const requestScrollToStep = useShipAttackStore((s) => s.requestScrollToStep)

  const rerunningSteps = useShipAttackStore((s) => s.rerunningSteps)
  const stageGroups = useStageGroups(steps, snapshot?.stages)

  if (!stageGroups || stageGroups.length === 0 || steps.length === 0) {
    return null
  }

  const handleStageClick = (group: StageGroup) => {
    if (selectedStageId === group.id) {
      selectStage(null, null)
      return
    }
    const firstStep = group.stepsInStage[0]
    if (!firstStep) {
      selectStage(group.id, null)
      return
    }
    const firstStepIndex = steps.findIndex((s) => s.stepNumber === firstStep.stepNumber)
    selectStage(group.id, firstStepIndex >= 0 ? firstStepIndex : null)
  }

  const handleStepClick = (idx: number) => {
    const target = selectedStepIndex === idx ? null : idx
    selectStep(target)
    requestScrollToStep(target)
  }

  return (
    <div className="flex items-center gap-2 overflow-x-auto border-b border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-1.5 scrollbar-none">
      {stageGroups.map((group) => {
        const isSelected = selectedStageId === group.id
        return (
          <button
            key={group.id}
            type="button"
            onClick={() => handleStageClick(group)}
            className={`shrink-0 rounded-md px-2 py-0.5 text-[10px] font-semibold transition-colors ${
              isSelected
                ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
            }`}
          >
            {group.name}
          </button>
        )
      })}
      <div className="h-4 w-px bg-[hsl(var(--border))]" />
      {steps.map((step, idx) => (
        <StepPill
          key={step.stepNumber}
          step={step}
          selected={selectedStepIndex === idx}
          onClick={() => handleStepClick(idx)}
          compact
          rerunning={rerunningSteps.has(step.stepNumber)}
        />
      ))}
    </div>
  )
}

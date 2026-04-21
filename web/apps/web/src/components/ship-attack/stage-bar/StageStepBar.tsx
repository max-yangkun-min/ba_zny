import { Check, Circle, Loader2, X } from "lucide-react"
import { useSessionSkillMeta } from "../hooks/use-session-skill-meta"
import { useShipAttackStore } from "../store"
import type { TaskGroupStatus } from "../../task/task-hierarchy"
import { StepPill } from "./StepPill"
import { type StageGroup, useStageGroups } from "./use-stage-groups"

const STAGE_STATUS_STYLES: Record<TaskGroupStatus, string> = {
  done: "border-emerald-300 bg-emerald-50 text-emerald-800",
  in_progress: "border-blue-400 bg-blue-50 text-blue-800",
  pending: "border-gray-200 bg-gray-50 text-gray-500",
  failed: "border-red-300 bg-red-50 text-red-800",
}

function StageStatusIcon({ status }: { status: TaskGroupStatus }) {
  switch (status) {
    case "done":
      return <Check size={12} strokeWidth={3} />
    case "in_progress":
      return <Loader2 size={12} className="animate-spin" />
    case "failed":
      return <X size={12} strokeWidth={3} />
    default:
      return <Circle size={10} />
  }
}

interface StageBadgeProps {
  group: StageGroup
  selected: boolean
  onClick: () => void
}

function StageBadge({ group, selected, onClick }: StageBadgeProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-semibold transition-all ${STAGE_STATUS_STYLES[group.groupStatus]} ${
        selected ? "ring-2 ring-offset-1 ring-current/30 shadow-sm" : "hover:opacity-80"
      }`}
    >
      <StageStatusIcon status={group.groupStatus} />
      <span>{group.name}</span>
      <span className="text-[10px] opacity-60">
        {group.stepsInStage.filter((s) => s.status === "done").length}/{group.stepsInStage.length}
      </span>
    </button>
  )
}

/**
 * 中栏顶部"阶段 + 步骤"两级进度条（R1）。
 *
 * - 仅在 SKILL.md frontmatter 声明了 stages 时渲染（否则回退到左栏的 HorizontalStepBar）
 * - 上行：每个阶段一个徽章，颜色聚合自子步骤；点击 = 选中阶段并联动到首个步骤
 * - 下行：所有步骤的细粒度 pill，复用 StepPill 组件
 */
export function StageStepBar() {
  const { snapshot } = useSessionSkillMeta()
  const steps = useShipAttackStore((s) => s.steps)
  const selectedStepIndex = useShipAttackStore((s) => s.selectedStepIndex)
  const selectedStageId = useShipAttackStore((s) => s.selectedStageId)
  const selectStep = useShipAttackStore((s) => s.selectStep)
  const selectStage = useShipAttackStore((s) => s.selectStage)
  const requestScrollToStep = useShipAttackStore((s) => s.requestScrollToStep)

  const rerunningSteps = useShipAttackStore((s) => s.rerunningSteps)
  const stageGroups = useStageGroups(steps, snapshot?.stages)

  if (!stageGroups || stageGroups.length === 0) {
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
    <div className="flex flex-col gap-2 border-b border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2">
      <div className="flex items-center gap-2 overflow-x-auto scrollbar-none">
        {stageGroups.map((group) => (
          <StageBadge
            key={group.id}
            group={group}
            selected={selectedStageId === group.id}
            onClick={() => handleStageClick(group)}
          />
        ))}
      </div>
      <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-none">
        {steps.map((step, idx) => (
          <StepPill
            key={step.stepNumber}
            step={step}
            selected={selectedStepIndex === idx}
            onClick={() => handleStepClick(idx)}
            rerunning={rerunningSteps.has(step.stepNumber)}
          />
        ))}
      </div>
    </div>
  )
}

import { useShipAttackStore } from "../store"
import { StepPill } from "./StepPill"
import type { StageGroup } from "./use-stage-groups"

interface StageStepsDropdownProps {
  /** 当前展开的阶段。所有步骤都来自 stage.stepsInStage（已按 step.n 排序） */
  stage: StageGroup
  /** 是否使用 compact 样式（FullscreenChatView 用）。三栏视图下传 false */
  compact?: boolean
}

/**
 * 展开阶段后，在阶段徽章正下方渲染的步骤 pill 下拉列表。
 *
 * ship-attack v2 PR4：替代原先"所有步骤同屏平铺"。需求 R1.2 / R1.3：
 * - 只渲染该阶段下的步骤（不是全部步骤）
 * - 单开单收由 store.expandedStageId 保证（同时最多一个下拉显示）
 */
export function StageStepsDropdown({ stage, compact = false }: StageStepsDropdownProps) {
  const steps = useShipAttackStore((s) => s.steps)
  const selectedStepIndex = useShipAttackStore((s) => s.selectedStepIndex)
  const selectStep = useShipAttackStore((s) => s.selectStep)
  const requestScrollToStep = useShipAttackStore((s) => s.requestScrollToStep)
  const rerunningSteps = useShipAttackStore((s) => s.rerunningSteps)

  if (stage.stepsInStage.length === 0) {
    // 阶段下暂无步骤（frontmatter 声明了但运行态还没产出），展开后显示占位文案
    return (
      <div className="px-1 py-1.5 text-[11px] text-[hsl(var(--muted-foreground))]">
        该阶段暂无步骤
      </div>
    )
  }

  const handleStepClick = (stepNumber: number) => {
    const idx = steps.findIndex((s) => s.stepNumber === stepNumber)
    if (idx < 0) return
    const target = selectedStepIndex === idx ? null : idx
    selectStep(target)
    requestScrollToStep(target)
  }

  return (
    <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-none px-1 py-1">
      {stage.stepsInStage.map((step) => {
        const globalIdx = steps.findIndex((s) => s.stepNumber === step.stepNumber)
        return (
          <StepPill
            key={step.stepNumber}
            step={step}
            selected={globalIdx >= 0 && selectedStepIndex === globalIdx}
            onClick={() => handleStepClick(step.stepNumber)}
            compact={compact}
            rerunning={rerunningSteps.has(step.stepNumber)}
          />
        )
      })}
    </div>
  )
}

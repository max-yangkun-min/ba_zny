import { Check, Circle, Loader2, X } from "lucide-react"
import { useSessionSkillMeta } from "../hooks/use-session-skill-meta"
import { useShipAttackStore } from "../store"
import type { TaskGroupStatus } from "../../task/task-hierarchy"
import { StageStepsDropdown } from "./StageStepsDropdown"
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
  expanded: boolean
  onClick: () => void
}

function StageBadge({ group, expanded, onClick }: StageBadgeProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-expanded={expanded}
      aria-expanded={expanded}
      className={`flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-semibold transition-all ${STAGE_STATUS_STYLES[group.groupStatus]} ${
        expanded ? "ring-2 ring-offset-1 ring-current/30 shadow-sm" : "hover:opacity-80"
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
 * 中栏顶部阶段进度条（ship-attack v2 PR4）。
 *
 * - 默认只显示一行阶段徽章，不铺开步骤（R1.1）
 * - 点击某个阶段 → 在其**正下方**展开该阶段的步骤下拉（R1.2）
 * - 单开单收：点其他阶段切换展开；再点当前阶段收起（R1.3 / R1.4）
 * - 切换 session 时所有阶段默认收起，包括正在执行的（R1.5，由 store 负责）
 * - 仅在 snapshot 声明 stages 时渲染；单级步骤场景下 return null，由左栏的
 *   HorizontalStepBar 接管展示（R1.7）
 */
export function StageStepBar() {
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
    <div className="flex flex-col gap-1 border-b border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2">
      <div className="flex items-center gap-2 overflow-x-auto scrollbar-none">
        {stageGroups.map((group) => (
          <StageBadge
            key={group.id}
            group={group}
            expanded={expandedStageId === group.id}
            onClick={() => toggleStage(group.id)}
          />
        ))}
      </div>
      {expandedStage && <StageStepsDropdown stage={expandedStage} />}
    </div>
  )
}

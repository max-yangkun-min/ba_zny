import type { StageSpec } from "@blade-hq/agent-kit/react"
import { useMemo } from "react"
import type { TaskGroupStatus } from "../../task/task-hierarchy"
import type { StepInfo } from "../types"

export interface StageGroup {
  id: string
  name: string
  stepsInStage: StepInfo[]
  groupStatus: TaskGroupStatus
}

/**
 * Aggregate StepInfo[] into stage-level groups according to frontmatter.stages.
 *
 * Returns null when stages are not declared, signaling callers to fall back to
 * the legacy single-row HorizontalStepBar behavior (R1.2).
 *
 * Stage status rule (R1.3, mirrors task-hierarchy.getGroupStatus):
 * - any step failed       → failed
 * - any step in_progress  → in_progress
 * - all steps done        → done
 * - otherwise             → pending
 */
export function useStageGroups(
  steps: StepInfo[],
  stages: StageSpec[] | undefined,
): StageGroup[] | null {
  return useMemo(() => {
    if (!stages || stages.length === 0) return null

    const stepByNumber = new Map(steps.map((s) => [s.stepNumber, s]))

    return stages.map<StageGroup>((stage) => {
      const stepsInStage = stage.steps
        .map(({ n }) => stepByNumber.get(n))
        .filter((s): s is StepInfo => s != null)
      return {
        id: stage.id,
        name: stage.name,
        stepsInStage,
        groupStatus: aggregateStatus(stepsInStage),
      }
    })
  }, [steps, stages])
}

function aggregateStatus(steps: StepInfo[]): TaskGroupStatus {
  if (steps.length === 0) return "pending"
  if (steps.some((s) => s.status === "failed")) return "failed"
  if (steps.some((s) => s.status === "in_progress")) return "in_progress"
  if (steps.every((s) => s.status === "done")) return "done"
  return "pending"
}

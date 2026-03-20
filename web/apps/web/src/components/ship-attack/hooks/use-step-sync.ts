import { useTaskStore, type Task } from "@agent/core"
import { useEffect, useMemo } from "react"
import { computeGroups } from "../../task/task-hierarchy"
import { useShipAttackStore } from "../store"
import type { StepInfo } from "../store"
import { useOutputFiles } from "./use-output-files"

const EMPTY_TASKS: Task[] = []

export function useStepSync(sessionId: string | null) {
  const tasks = useTaskStore((s) =>
    sessionId ? (s.tasks[sessionId] ?? EMPTY_TASKS) : EMPTY_TASKS,
  )
  const setSteps = useShipAttackStore((s) => s.setSteps)
  const selectStep = useShipAttackStore((s) => s.selectStep)
  const stepFiles = useOutputFiles(sessionId)

  const taskGroups = useMemo(() => computeGroups(tasks), [tasks])

  const steps = useMemo<StepInfo[]>(() => {
    // When tasks exist, use task groups as the skeleton
    if (taskGroups.length > 0) {
      return taskGroups.map((group) => {
        const stepNumber = Number.parseInt(group.root.number.split(".")[0], 10) || 0
        return {
          stepNumber,
          stepTitle: group.root.goal,
          status: group.groupStatus,
          files: stepFiles.get(stepNumber) ?? [],
        }
      })
    }

    // No tasks — derive steps purely from output directories
    if (stepFiles.size === 0) return []
    return Array.from(stepFiles.entries())
      .sort(([a], [b]) => a - b)
      .map(([stepNumber, files]) => ({
        stepNumber,
        stepTitle: `步骤 ${stepNumber}`,
        status: "done" as const,
        files,
      }))
  }, [taskGroups, stepFiles])

  // Sync steps to store and clamp selection if out of bounds
  useEffect(() => {
    setSteps(steps)
    const currentIndex = useShipAttackStore.getState().selectedStepIndex
    if (currentIndex != null && currentIndex >= steps.length) {
      selectStep(null)
    }
  }, [steps, setSteps, selectStep])

  // Reset selection when session changes
  useEffect(() => {
    selectStep(null)
  }, [sessionId, selectStep])
}

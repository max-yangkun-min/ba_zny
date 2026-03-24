import { useTaskStore, type Task } from "@agent/core"
import { useEffect, useMemo } from "react"
import { computeGroups } from "../../task/task-hierarchy"
import { useShipAttackStore } from "../store"
import type { StepInfo } from "../store"
import { useOutputFiles } from "./use-output-files"

const EMPTY_TASKS: Task[] = []

const LABEL_MAP: Record<string, string> = {
  situation: "态势分析",
  threat: "威胁识别",
  strike: "打击方案",
  assessment: "效果评估",
  plan: "行动计划",
  report: "报告生成",
  analysis: "分析研判",
  decision: "决策建议",
  defense: "防御部署",
  recon: "侦察预警",
}

function formatStepLabel(dirName: string): string {
  const suffix = dirName.replace(/^step\d+_?/, "")
  if (!suffix) return dirName
  return LABEL_MAP[suffix] ?? suffix.replace(/_/g, " ")
}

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
        const entry = stepFiles.get(stepNumber)
        return {
          stepNumber,
          stepTitle: entry ? formatStepLabel(entry.dirName) : group.root.goal,
          status: group.groupStatus,
          files: entry?.files ?? [],
        }
      })
    }

    // No tasks — derive steps purely from output directories
    if (stepFiles.size === 0) return []
    return Array.from(stepFiles.entries())
      .sort(([a], [b]) => a - b)
      .map(([stepNumber, entry]) => ({
        stepNumber,
        stepTitle: formatStepLabel(entry.dirName),
        status: "done" as const,
        files: entry.files,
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

  // Reset steps and selection when session changes
  useEffect(() => {
    setSteps([])
    selectStep(null)
  }, [sessionId, setSteps, selectStep])
}

import { type Task, useSessionStore, useTaskStore } from "@agent/core"
import { useMemo } from "react"
import { create } from "zustand"
import type { TaskGroupStatus } from "../task/task-hierarchy"
import { computeGroups } from "../task/task-hierarchy"
import { useOutputFiles } from "./hooks/use-output-files"

const EMPTY_TASKS: Task[] = []

const LABEL_MAP: Record<string, string> = {
  situation: "态势分析",
  threat: "威胁识别",
  transit: "航渡部署",
  deployment: "兵力部署",
  weapons: "武器配置",
  "3d_strike": "立体打击",
  routes_tot: "航线规划",
  salvo: "齐射方案",
  overview: "综合态势",
  strike: "打击方案",
  assessment: "效果评估",
  plan: "行动计划",
  report: "报告生成",
  analysis: "分析研判",
  decision: "决策建议",
  defense: "防御部署",
  recon: "侦察预警",
}

export interface StepInfo {
  stepNumber: number
  stepTitle: string
  status: TaskGroupStatus
  files: { path: string; fileName: string }[]
}

// --- Zustand store for UI state (selection + scroll) ---

interface ShipAttackUIState {
  selectedStepIndex: number | null
  scrollToStep: number | null
  selectStep: (index: number | null) => void
  requestScrollToStep: (index: number | null) => void
  clearScrollRequest: () => void
}

const useShipAttackUIStore = create<ShipAttackUIState>()((set) => ({
  selectedStepIndex: null,
  scrollToStep: null,
  selectStep: (index) => set({ selectedStepIndex: index }),
  requestScrollToStep: (index) => set({ scrollToStep: index }),
  clearScrollRequest: () => set({ scrollToStep: null }),
}))

// Auto-reset selection when active session changes
useSessionStore.subscribe((state, prev) => {
  if (state.activeSessionId !== prev.activeSessionId) {
    useShipAttackUIStore.setState({ selectedStepIndex: null, scrollToStep: null })
  }
})

// --- Derived steps hook (uses React hooks: useTaskStore + useQuery) ---

function formatStepLabel(dirName: string): string {
  const suffix = dirName.replace(/^step\d+_?/, "")
  if (!suffix) return dirName
  return LABEL_MAP[suffix] ?? suffix.replace(/_/g, " ")
}

function useDerivedSteps(sessionId: string | null): StepInfo[] {
  const tasks = useTaskStore((state) =>
    sessionId ? (state.tasks[sessionId] ?? EMPTY_TASKS) : EMPTY_TASKS,
  )
  const stepFiles = useOutputFiles(sessionId)
  const taskGroups = useMemo(() => computeGroups(tasks), [tasks])

  return useMemo<StepInfo[]>(() => {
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

    if (stepFiles.size === 0) return []

    return Array.from(stepFiles.entries())
      .sort(([a], [b]) => a - b)
      .map(([stepNumber, entry]) => ({
        stepNumber,
        stepTitle: formatStepLabel(entry.dirName),
        status: "done" as const,
        files: entry.files,
      }))
  }, [stepFiles, taskGroups])
}

// --- Public API: combined hook with same selector interface ---

export type ShipAttackState = {
  steps: StepInfo[]
  selectedStepIndex: number | null
  scrollToStep: number | null
  selectStep: (index: number | null) => void
  requestScrollToStep: (index: number | null) => void
  clearScrollRequest: () => void
}

export function useShipAttackStore<T>(selector: (state: ShipAttackState) => T): T {
  const sessionId = useSessionStore((s) => s.activeSessionId)
  const steps = useDerivedSteps(sessionId)
  const uiState = useShipAttackUIStore()
  // Clamp selection against current steps
  const selectedStepIndex =
    uiState.selectedStepIndex != null && steps[uiState.selectedStepIndex]
      ? uiState.selectedStepIndex
      : null
  return selector({
    steps,
    selectedStepIndex,
    scrollToStep: uiState.scrollToStep,
    selectStep: uiState.selectStep,
    requestScrollToStep: uiState.requestScrollToStep,
    clearScrollRequest: uiState.clearScrollRequest,
  })
}

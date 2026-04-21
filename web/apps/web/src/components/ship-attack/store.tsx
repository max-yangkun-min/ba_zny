import { type Task, useSessionStore, useTaskStore } from "@agent/core"
import { useEffect } from "react"
import { create } from "zustand"
import { useSessionSkillMeta } from "./hooks/use-session-skill-meta"
import { useOutputFiles } from "./hooks/use-output-files"
import { useStepManifestView } from "./hooks/use-step-manifest-view"
import type { StepInfo } from "./types"

export type { StepInfo }

const EMPTY_TASKS: Task[] = []

// --- Zustand store for UI state (selection + scroll) ---

interface ShipAttackUIState {
  selectedStepIndex: number | null
  selectedStageId: string | null
  scrollToStep: number | null
  /** PR6: step 编号集合，处于"重跑中"视觉态（黄色 + 转圈图标）。
   *  由 whatif 发送瞬间本地 markRerunning；收到 task:updated 含对应 step 的
   *  in_progress 状态时 clearRerunning 单个。 */
  rerunningSteps: ReadonlySet<number>
  selectStep: (index: number | null) => void
  selectStage: (stageId: string | null, firstStepIndex: number | null) => void
  requestScrollToStep: (index: number | null) => void
  clearScrollRequest: () => void
  markRerunning: (fromStep: number, toStep: number) => void
  clearRerunning: (stepNumber: number) => void
}

const EMPTY_RERUN_SET: ReadonlySet<number> = new Set()

const useShipAttackUIStore = create<ShipAttackUIState>()((set) => ({
  selectedStepIndex: null,
  selectedStageId: null,
  scrollToStep: null,
  rerunningSteps: EMPTY_RERUN_SET,
  selectStep: (index) => set({ selectedStepIndex: index, selectedStageId: null }),
  // selectStage 由调用方算好 firstStepIndex 传入；store 不直接知道 stage→step 映射
  selectStage: (stageId, firstStepIndex) =>
    set({
      selectedStageId: stageId,
      selectedStepIndex: firstStepIndex,
      scrollToStep: firstStepIndex,
    }),
  requestScrollToStep: (index) => set({ scrollToStep: index }),
  clearScrollRequest: () => set({ scrollToStep: null }),
  markRerunning: (fromStep, toStep) =>
    set((state) => {
      const next = new Set(state.rerunningSteps)
      for (let n = fromStep; n <= toStep; n++) next.add(n)
      return { rerunningSteps: next }
    }),
  clearRerunning: (stepNumber) =>
    set((state) => {
      if (!state.rerunningSteps.has(stepNumber)) return state
      const next = new Set(state.rerunningSteps)
      next.delete(stepNumber)
      return { rerunningSteps: next }
    }),
}))

// Auto-reset selection when active session changes
useSessionStore.subscribe((state, prev) => {
  if (state.activeSessionId !== prev.activeSessionId) {
    useShipAttackUIStore.setState({
      selectedStepIndex: null,
      selectedStageId: null,
      scrollToStep: null,
      rerunningSteps: EMPTY_RERUN_SET,
    })
  }
})

// --- Public API: combined hook with same selector interface ---

export type ShipAttackState = {
  steps: StepInfo[]
  selectedStepIndex: number | null
  selectedStageId: string | null
  scrollToStep: number | null
  rerunningSteps: ReadonlySet<number>
  selectStep: (index: number | null) => void
  selectStage: (stageId: string | null, firstStepIndex: number | null) => void
  requestScrollToStep: (index: number | null) => void
  clearScrollRequest: () => void
  markRerunning: (fromStep: number, toStep: number) => void
  clearRerunning: (stepNumber: number) => void
}

export function useShipAttackStore<T>(selector: (state: ShipAttackState) => T): T {
  const sessionId = useSessionStore((s) => s.activeSessionId)
  const tasks = useTaskStore((state) =>
    sessionId ? (state.tasks[sessionId] ?? EMPTY_TASKS) : EMPTY_TASKS,
  )
  const outputFiles = useOutputFiles(sessionId)
  const { snapshot } = useSessionSkillMeta()
  const steps = useStepManifestView(snapshot, tasks, outputFiles)
  const uiState = useShipAttackUIStore()

  // R5 PR6: 收到任一 step 的 in_progress 或 done 状态后清除它的 rerunning 标记。
  // 这让"重跑中"黄色视觉态在 agent 真正开始重跑该 step 时自然退场。
  useEffect(() => {
    if (uiState.rerunningSteps.size === 0) return
    for (const step of steps) {
      if (
        uiState.rerunningSteps.has(step.stepNumber) &&
        (step.status === "in_progress" || step.status === "done")
      ) {
        uiState.clearRerunning(step.stepNumber)
      }
    }
  }, [steps, uiState])

  // Clamp selection against current steps
  const selectedStepIndex =
    uiState.selectedStepIndex != null && steps[uiState.selectedStepIndex]
      ? uiState.selectedStepIndex
      : null
  return selector({
    steps,
    selectedStepIndex,
    selectedStageId: uiState.selectedStageId,
    scrollToStep: uiState.scrollToStep,
    rerunningSteps: uiState.rerunningSteps,
    selectStep: uiState.selectStep,
    selectStage: uiState.selectStage,
    requestScrollToStep: uiState.requestScrollToStep,
    clearScrollRequest: uiState.clearScrollRequest,
    markRerunning: uiState.markRerunning,
    clearRerunning: uiState.clearRerunning,
  })
}

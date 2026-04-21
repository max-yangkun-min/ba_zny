import { type Task, useSessionStore, useTaskStore } from "@agent/core"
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
  selectStep: (index: number | null) => void
  selectStage: (stageId: string | null, firstStepIndex: number | null) => void
  requestScrollToStep: (index: number | null) => void
  clearScrollRequest: () => void
}

const useShipAttackUIStore = create<ShipAttackUIState>()((set) => ({
  selectedStepIndex: null,
  selectedStageId: null,
  scrollToStep: null,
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
}))

// Auto-reset selection when active session changes
useSessionStore.subscribe((state, prev) => {
  if (state.activeSessionId !== prev.activeSessionId) {
    useShipAttackUIStore.setState({
      selectedStepIndex: null,
      selectedStageId: null,
      scrollToStep: null,
    })
  }
})

// --- Public API: combined hook with same selector interface ---

export type ShipAttackState = {
  steps: StepInfo[]
  selectedStepIndex: number | null
  selectedStageId: string | null
  scrollToStep: number | null
  selectStep: (index: number | null) => void
  selectStage: (stageId: string | null, firstStepIndex: number | null) => void
  requestScrollToStep: (index: number | null) => void
  clearScrollRequest: () => void
}

export function useShipAttackStore<T>(selector: (state: ShipAttackState) => T): T {
  const sessionId = useSessionStore((s) => s.activeSessionId)
  const tasks = useTaskStore((state) =>
    sessionId ? (state.tasks[sessionId] ?? EMPTY_TASKS) : EMPTY_TASKS,
  )
  const outputFiles = useOutputFiles(sessionId)
  const { skill } = useSessionSkillMeta()
  const steps = useStepManifestView(skill, tasks, outputFiles)
  const uiState = useShipAttackUIStore()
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
    selectStep: uiState.selectStep,
    selectStage: uiState.selectStage,
    requestScrollToStep: uiState.requestScrollToStep,
    clearScrollRequest: uiState.clearScrollRequest,
  })
}

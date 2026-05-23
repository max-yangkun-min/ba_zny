import { type Task, useSessionStore, useTaskStore } from "@blade-hq/agent-kit/react"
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
  scrollToStep: number | null
  /** ship-attack v2 PR4：当前展开步骤下拉的阶段 id；null = 全部收起。
   *  单开单收：toggleStage 语义确保同一时刻最多一个阶段处于展开态。
   *  切换 session 时自动归 null。 */
  expandedStageId: string | null
  /** PR6: step 编号集合，处于"重跑中"视觉态（黄色 + 转圈图标）。
   *  由 whatif 发送瞬间本地 markRerunning；收到 task:updated 含对应 step 的
   *  in_progress 状态时 clearRerunning 单个。 */
  rerunningSteps: ReadonlySet<number>
  selectStep: (index: number | null) => void
  setExpandedStageId: (stageId: string | null) => void
  toggleStage: (stageId: string) => void
  requestScrollToStep: (index: number | null) => void
  clearScrollRequest: () => void
  markRerunning: (fromStep: number, toStep: number) => void
  clearRerunning: (stepNumber: number) => void
}

const EMPTY_RERUN_SET: ReadonlySet<number> = new Set()

const useShipAttackUIStore = create<ShipAttackUIState>()((set) => ({
  selectedStepIndex: null,
  scrollToStep: null,
  expandedStageId: null,
  rerunningSteps: EMPTY_RERUN_SET,
  selectStep: (index) => set({ selectedStepIndex: index }),
  setExpandedStageId: (stageId) => set({ expandedStageId: stageId }),
  toggleStage: (stageId) =>
    set((state) => ({
      // 单开单收：当前展开该 stage → 置 null；否则替换为新 stage（原有展开自动收起）
      expandedStageId: state.expandedStageId === stageId ? null : stageId,
    })),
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
      scrollToStep: null,
      // v2 PR4：切换 session 时所有阶段默认收起，不保留上一会话的展开状态
      expandedStageId: null,
      rerunningSteps: EMPTY_RERUN_SET,
    })
  }
})

// --- Public API: combined hook with same selector interface ---

export type ShipAttackState = {
  steps: StepInfo[]
  selectedStepIndex: number | null
  scrollToStep: number | null
  expandedStageId: string | null
  rerunningSteps: ReadonlySet<number>
  selectStep: (index: number | null) => void
  setExpandedStageId: (stageId: string | null) => void
  toggleStage: (stageId: string) => void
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
    scrollToStep: uiState.scrollToStep,
    expandedStageId: uiState.expandedStageId,
    rerunningSteps: uiState.rerunningSteps,
    selectStep: uiState.selectStep,
    setExpandedStageId: uiState.setExpandedStageId,
    toggleStage: uiState.toggleStage,
    requestScrollToStep: uiState.requestScrollToStep,
    clearScrollRequest: uiState.clearScrollRequest,
    markRerunning: uiState.markRerunning,
    clearRerunning: uiState.clearRerunning,
  })
}

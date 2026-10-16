import type { ResourceBase } from "@/agent"
import { create } from "zustand"
import type { FlowStepView, FlowViewModel } from "@/components/skill-editor/flow-model"

export interface FlowEditState {
  sessionId: string
  name: string
  flow: FlowViewModel
  baseText: string
  baseSteps: FlowStepView[]
  selectedId: string | null
}

export type WorkbenchTab = "definition" | "test"

interface WorkbenchState {
  activeWorkspaceTab: WorkbenchTab
  selectedResource: ResourceBase | null
  detailPanelOpen: boolean
  testSessionId: string | null
  testSessionResetVersion: number
  chatDraft: { sessionId: string; text: string; key: string } | null
  setActiveWorkspaceTab: (tab: WorkbenchTab) => void
  setSelectedResource: (resource: ResourceBase | null) => void
  setDetailPanelOpen: (open: boolean) => void
  setTestSessionId: (id: string | null) => void
  resetTestSession: () => void
  setChatDraft: (sessionId: string, text: string) => void
  flowEdit: FlowEditState | null
  setFlowEdit: (next: FlowEditState | null) => void
  updateFlowSteps: (fn: (steps: FlowStepView[]) => FlowStepView[], select?: string | null) => void
  selectFlowStep: (id: string | null) => void
}

export function createWorkbenchStore() {
  return create<WorkbenchState>((set) => ({
    activeWorkspaceTab: "definition",
    selectedResource: null,
    detailPanelOpen: false,
    testSessionId: null,
    testSessionResetVersion: 0,
    chatDraft: null,
    setActiveWorkspaceTab: (tab) => set({ activeWorkspaceTab: tab }),
    setSelectedResource: (resource) => set({ selectedResource: resource }),
    setDetailPanelOpen: (open) => set({ detailPanelOpen: open }),
    setTestSessionId: (id) => set({ testSessionId: id }),
    resetTestSession: () =>
      set((state) => ({ testSessionResetVersion: state.testSessionResetVersion + 1 })),
    setChatDraft: (sessionId, text) => set({ chatDraft: { sessionId, text, key: `${Date.now()}` } }),
    flowEdit: null,
    setFlowEdit: (next) => set({ flowEdit: next }),
    updateFlowSteps: (fn, select) =>
      set((state) => {
        if (!state.flowEdit) return {}
        const steps = fn(state.flowEdit.flow.steps)
        const selectedId = select === undefined ? state.flowEdit.selectedId : select
        return { flowEdit: { ...state.flowEdit, flow: { ...state.flowEdit.flow, steps }, selectedId } }
      }),
    selectFlowStep: (id) =>
      set((state) => (state.flowEdit ? { flowEdit: { ...state.flowEdit, selectedId: id } } : {})),
  }))
}

export const useSkillCreatorStore = createWorkbenchStore()
export const useSolutionGenerateStore = createWorkbenchStore()

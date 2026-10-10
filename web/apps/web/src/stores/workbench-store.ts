import type { ResourceBase } from "@/agent"
import { create } from "zustand"
import type { FlowStepView, FlowViewModel } from "@/components/skill-editor/flow-model"

/** 技能编辑器「人工编辑」模式的草稿：右栏换成节点表单，画布可拖拽，完成时写回文件。 */
export interface FlowEditState {
  sessionId: string
  name: string
  flow: FlowViewModel
  /** 进入时的文件原文与步骤：完成时比对（期间文件被改过要确认），并数改了几处。 */
  baseText: string
  baseSteps: FlowStepView[]
  selectedId: string | null
}

/** 左侧工作区显示的是定义本身（技能 / 方案）还是它的测试会话的文件。 */
export type WorkbenchTab = "definition" | "test"

interface WorkbenchState {
  /** 右侧编辑器也跟着这个值切换显示的会话，测试工作区里点的文件才能在编辑器里预览。 */
  activeWorkspaceTab: WorkbenchTab
  selectedResource: ResourceBase | null
  detailPanelOpen: boolean
  /** 测试会话 ID（方案编辑器从后端拿到后放这里，技能编辑器从 skill-info 读）。 */
  testSessionId: string | null
  /** 每次「用最新数据重新测试」加一，测试面板据此重新接入会话。 */
  testSessionResetVersion: number
  /** 别的面板往右侧对话框里预填一句话（key 变了对话框才换内容；只给同一个会话用）。 */
  chatDraft: { sessionId: string; text: string; key: string } | null
  setActiveWorkspaceTab: (tab: WorkbenchTab) => void
  setSelectedResource: (resource: ResourceBase | null) => void
  setDetailPanelOpen: (open: boolean) => void
  setTestSessionId: (id: string | null) => void
  resetTestSession: () => void
  setChatDraft: (sessionId: string, text: string) => void
  flowEdit: FlowEditState | null
  setFlowEdit: (next: FlowEditState | null) => void
  /** 改草稿步骤；select 给了就顺手选中它（新拖进来的节点）。 */
  updateFlowSteps: (fn: (steps: FlowStepView[]) => FlowStepView[], select?: string | null) => void
  selectFlowStep: (id: string | null) => void
}

/**
 * 技能编辑器与方案编辑器的工作台状态：同一份实现，各建一个实例，两边互不串。
 * 纯界面状态，不持久化。
 */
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

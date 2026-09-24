import type { ResourceBase } from "@/agent"
import { create } from "zustand"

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
  setActiveWorkspaceTab: (tab: WorkbenchTab) => void
  setSelectedResource: (resource: ResourceBase | null) => void
  setDetailPanelOpen: (open: boolean) => void
  setTestSessionId: (id: string | null) => void
  resetTestSession: () => void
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
    setActiveWorkspaceTab: (tab) => set({ activeWorkspaceTab: tab }),
    setSelectedResource: (resource) => set({ selectedResource: resource }),
    setDetailPanelOpen: (open) => set({ detailPanelOpen: open }),
    setTestSessionId: (id) => set({ testSessionId: id }),
    resetTestSession: () =>
      set((state) => ({ testSessionResetVersion: state.testSessionResetVersion + 1 })),
  }))
}

export const useSkillCreatorStore = createWorkbenchStore()
export const useSolutionGenerateStore = createWorkbenchStore()

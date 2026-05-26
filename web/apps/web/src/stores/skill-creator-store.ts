import { create } from "zustand"
import type { ResourceBase } from "@blade-hq/agent-kit/react"

export type WorkspaceTab = "skill" | "test"

interface SkillCreatorState {
  activeView: "markdown" | "flow"
  selectedResource: ResourceBase | null
  detailPanelOpen: boolean
  /** 左侧工作区当前显示的是技能定义还是 SKILL 测试 session 的文件。
   * 右侧 TextEditor 也根据这个值切换显示的 sessionId，确保点击测试
   * 工作区的文件能在编辑器里预览。 */
  activeWorkspaceTab: WorkspaceTab
  setActiveView: (view: "markdown" | "flow") => void
  setSelectedResource: (resource: ResourceBase | null) => void
  setDetailPanelOpen: (open: boolean) => void
  toggleDetailPanel: () => void
  setActiveWorkspaceTab: (tab: WorkspaceTab) => void
}

export const useSkillCreatorStore = create<SkillCreatorState>((set) => ({
  activeView: "flow",
  selectedResource: null,
  detailPanelOpen: false,
  activeWorkspaceTab: "skill",

  setActiveView: (view: "markdown" | "flow") => {
    set({ activeView: view })
  },

  setSelectedResource: (resource: ResourceBase | null) => {
    set({ selectedResource: resource })
  },

  setDetailPanelOpen: (open: boolean) => {
    set({ detailPanelOpen: open })
  },

  toggleDetailPanel: () => {
    set((state) => ({ detailPanelOpen: !state.detailPanelOpen }))
  },

  setActiveWorkspaceTab: (tab: WorkspaceTab) => {
    set({ activeWorkspaceTab: tab })
  },
}))

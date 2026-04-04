import { create } from "zustand"
import type { ResourceBase } from "@agent/core"

interface SkillCreatorInfo {
  skillId: string
  description: string
}

interface SkillCreatorState {
  pendingSkills: Record<string, SkillCreatorInfo>
  activeView: "markdown" | "flow"
  selectedResource: ResourceBase | null
  detailPanelOpen: boolean
  setSkillInfo: (sessionId: string, info: SkillCreatorInfo) => void
  getSkillInfo: (sessionId: string) => SkillCreatorInfo | null
  clearSkillInfo: (sessionId: string) => void
  setActiveView: (view: "markdown" | "flow") => void
  setSelectedResource: (resource: ResourceBase | null) => void
  setDetailPanelOpen: (open: boolean) => void
  toggleDetailPanel: () => void
}

export const useSkillCreatorStore = create<SkillCreatorState>((set, get) => ({
  pendingSkills: {},
  activeView: "flow",
  selectedResource: null,
  detailPanelOpen: false,

  setSkillInfo: (sessionId: string, info: SkillCreatorInfo) => {
    set((state) => ({
      pendingSkills: {
        ...state.pendingSkills,
        [sessionId]: info,
      },
    }))
  },

  getSkillInfo: (sessionId: string) => {
    const state = get()
    return state.pendingSkills[sessionId] || null
  },

  clearSkillInfo: (sessionId: string) => {
    set((state) => {
      const { [sessionId]: _, ...rest } = state.pendingSkills
      return { pendingSkills: rest }
    })
  },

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
}))

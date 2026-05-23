import { create } from "zustand"
import type { ResourceBase } from "@blade-hq/agent-kit/react"

interface SkillCreatorState {
  activeView: "markdown" | "flow"
  selectedResource: ResourceBase | null
  detailPanelOpen: boolean
  setActiveView: (view: "markdown" | "flow") => void
  setSelectedResource: (resource: ResourceBase | null) => void
  setDetailPanelOpen: (open: boolean) => void
  toggleDetailPanel: () => void
}

export const useSkillCreatorStore = create<SkillCreatorState>((set) => ({
  activeView: "flow",
  selectedResource: null,
  detailPanelOpen: false,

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

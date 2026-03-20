import { create } from "zustand"
import type { TaskGroupStatus } from "../task/task-hierarchy"

export interface PhaseInfo {
  phaseNumber: string
  phaseTitle: string
  status: TaskGroupStatus
  messageStartIndex: number
  files: { path: string; fileName: string }[]
}

interface ShipAttackState {
  activePhaseIndex: number | null
  phases: PhaseInfo[]
  setActivePhaseIndex: (index: number | null) => void
  setPhases: (phases: PhaseInfo[]) => void
}

export const useShipAttackStore = create<ShipAttackState>((set) => ({
  activePhaseIndex: null,
  phases: [],
  setActivePhaseIndex: (index) => set({ activePhaseIndex: index }),
  setPhases: (phases) => set({ phases }),
}))

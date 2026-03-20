import { create } from "zustand"
import type { TaskGroupStatus } from "../task/task-hierarchy"

export interface StepInfo {
  stepNumber: number
  stepTitle: string
  status: TaskGroupStatus
  files: { path: string; fileName: string }[]
}

interface ShipAttackState {
  steps: StepInfo[]
  selectedStepIndex: number | null
  setSteps: (steps: StepInfo[]) => void
  selectStep: (index: number | null) => void
}

export const useShipAttackStore = create<ShipAttackState>((set) => ({
  steps: [],
  selectedStepIndex: null,
  setSteps: (steps) => set({ steps }),
  selectStep: (index) => set({ selectedStepIndex: index }),
}))

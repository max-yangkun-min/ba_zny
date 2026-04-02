import { create } from "zustand"

interface SkillCreatorInfo {
  name: string
  description: string
}

interface SkillCreatorState {
  pendingSkills: Record<string, SkillCreatorInfo>
  setSkillInfo: (sessionId: string, info: SkillCreatorInfo) => void
  getSkillInfo: (sessionId: string) => SkillCreatorInfo | null
  clearSkillInfo: (sessionId: string) => void
}

export const useSkillCreatorStore = create<SkillCreatorState>((set, get) => ({
  pendingSkills: {},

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
}))

import { create } from "zustand"
import { createJSONStorage, persist } from "zustand/middleware"

export type SkillManagerTab = "all" | "workspace" | "upload" | "bladehub"

interface SkillLibraryState {
  skillManagerTab: SkillManagerTab
  importedSkillsBySession: Record<string, Record<string, string>>
  locallyUploadedSkillsBySession: Record<string, string[]>
  setSkillManagerTab: (tab: SkillManagerTab) => void
  markSkillImported: (sessionId: string, skillId: string, dirName: string) => void
  unmarkSkillImported: (sessionId: string, skillId: string) => void
  markSkillsUploadedLocally: (sessionId: string, skillIds: string[]) => void
  unmarkSkillUploadedLocally: (sessionId: string, skillId: string) => void
}

export const useSkillLibraryStore = create<SkillLibraryState>()(
  persist(
    (set) => ({
      skillManagerTab: "all",
      importedSkillsBySession: {},
      locallyUploadedSkillsBySession: {},

      setSkillManagerTab: (tab) => set({ skillManagerTab: tab }),

      markSkillImported: (sessionId, skillId, dirName) =>
        set((state) => ({
          importedSkillsBySession: {
            ...state.importedSkillsBySession,
            [sessionId]: { ...(state.importedSkillsBySession[sessionId] ?? {}), [skillId]: dirName },
          },
        })),

      unmarkSkillImported: (sessionId, skillId) =>
        set((state) => {
          const sessionMap = state.importedSkillsBySession[sessionId]
          if (!sessionMap || !(skillId in sessionMap)) return state
          const { [skillId]: _removed, ...rest } = sessionMap
          return {
            importedSkillsBySession: { ...state.importedSkillsBySession, [sessionId]: rest },
          }
        }),

      markSkillsUploadedLocally: (sessionId, skillIds) => {
        if (skillIds.length === 0) return
        set((state) => {
          const existing = state.locallyUploadedSkillsBySession[sessionId] ?? []
          const merged = [...existing]
          for (const id of skillIds) {
            if (!merged.includes(id)) merged.push(id)
          }
          return {
            locallyUploadedSkillsBySession: {
              ...state.locallyUploadedSkillsBySession,
              [sessionId]: merged,
            },
          }
        })
      },

      unmarkSkillUploadedLocally: (sessionId, skillId) =>
        set((state) => {
          const existing = state.locallyUploadedSkillsBySession[sessionId]
          if (!existing?.includes(skillId)) return state
          return {
            locallyUploadedSkillsBySession: {
              ...state.locallyUploadedSkillsBySession,
              [sessionId]: existing.filter((id) => id !== skillId),
            },
          }
        }),
    }),
    {
      name: "blade-solution-generate-local-uploads",
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({
        locallyUploadedSkillsBySession: state.locallyUploadedSkillsBySession,
      }),
    },
  ),
)

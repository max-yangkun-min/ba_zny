import { create } from "zustand"
import { createJSONStorage, persist } from "zustand/middleware"

export type SkillManagerTab = "all" | "workspace" | "upload" | "bladehub"

interface SkillLibraryState {
  skillManagerTab: SkillManagerTab
  /**
   * BladeHub 已导入技能：{ sessionId: { skillId: dirName } }。
   * 放在 store 里是因为 BladeHubTab 按条件挂载，切 Tab 会卸载组件，状态留在组件里
   * 切回来就变回「导入」按钮。按 sessionId 分组避免换会话串味。
   */
  importedSkillsBySession: Record<string, Record<string, string>>
  /**
   * 本地上传解析出的技能：{ sessionId: [skillId, ...] }。「本地上传」Tab 只展示这些，
   * 与智能体在工作区里造的、从 BladeHub 导入的区分开。持久化到 localStorage，刷新不丢。
   */
  locallyUploadedSkillsBySession: Record<string, string[]>
  setSkillManagerTab: (tab: SkillManagerTab) => void
  markSkillImported: (sessionId: string, skillId: string, dirName: string) => void
  unmarkSkillImported: (sessionId: string, skillId: string) => void
  markSkillsUploadedLocally: (sessionId: string, skillIds: string[]) => void
  unmarkSkillUploadedLocally: (sessionId: string, skillId: string) => void
}

/** 方案编辑器「技能」视图的记录。只持久化本地上传标记，localStorage 键名沿用旧 store 的。 */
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
          // 保留顺序、去重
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

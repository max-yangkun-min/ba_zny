import { create } from "zustand"
import { persist, createJSONStorage } from "zustand/middleware"
import type { ResourceBase } from "@blade-hq/agent-kit/react"

/** 详情面板所需的资源扩展字段 */
export type SelectedResource = ResourceBase & {
  type?: string
  subtype?: string
  provider_type?: string
  normalized_url?: string
  health_status?: string
  healthStatus?: string
  discovered_tools?: Array<unknown>
  discoveredTools?: Array<unknown>
  tools?: Array<unknown>
  driver?: string
  base_url?: string
  kg_name?: string
  config?: Record<string, unknown>
  [key: string]: unknown
}

export type WorkspaceTab = "solution" | "test"
export type ResourceViewTab = "referenced" | "global"
export type VisualizationSubTab = "structure" | "content" | "graph"
export type SkillManagerTab = "all" | "workspace" | "upload" | "bladehub"

interface SolutionGenerateState {
  /** 当前激活的视图（markdown / flow）— 保留兼容 */
  activeView: "markdown" | "flow"
  /** 当前选中的资源 */
  selectedResource: SelectedResource | null
  /** 详情面板是否打开 */
  detailPanelOpen: boolean
  /** 左侧工作区当前显示的是 Solution 定义还是 Solution 测试 session 的文件 */
  activeWorkspaceTab: WorkspaceTab
  /** Solution 测试会话 ID（从后端获取） */
  solutionTestSessionId: string | null
  /** 每次"用最新数据重新测试"时递增，触发 SolutionGeneratePage 重新 attach */
  testSessionResetVersion: number
  /** 资源视图的子 Tab */
  resourceViewTab: ResourceViewTab
  /** 可视化视图的子 Tab */
  visualizationSubTab: VisualizationSubTab
  /** 资源视图中的搜索关键词 */
  resourceSearchQuery: string
  /** 技能管理器 Tab */
  skillManagerTab: SkillManagerTab
  /**
   * BladeHub 已导入技能表：{ sessionId: { skillId: dirName } }。
   * 提到 store 是因为 BladeHubTab 是按条件挂载的，切 Tab 会卸载组件，
   * 把状态留在组件里就会在切换后回到"导入"按钮。sessionId 分组避免换会话串味。
   */
  importedSkillsBySession: Record<string, Record<string, string>>
  /**
   * 本地上传的 skill id 列表：{ sessionId: [skillId, ...] }。
   * 用来在「本地上传」Tab 里只展示用户亲手上传解析出来的 skill，
   * 跟「工作区制作」AI 自己造的、「BladeHub」导入的区分开。
   * 持久化到 localStorage，刷新页面也不丢。
   */
  locallyUploadedSkillsBySession: Record<string, string[]>

  // Actions
  setActiveView: (view: "markdown" | "flow") => void
  setSelectedResource: (resource: SelectedResource | null) => void
  setDetailPanelOpen: (open: boolean) => void
  toggleDetailPanel: () => void
  setActiveWorkspaceTab: (tab: WorkspaceTab) => void
  setSolutionTestSessionId: (id: string | null) => void
  incrementTestSessionResetVersion: () => void
  setResourceViewTab: (tab: ResourceViewTab) => void
  setVisualizationSubTab: (tab: VisualizationSubTab) => void
  setResourceSearchQuery: (query: string) => void
  setSkillManagerTab: (tab: SkillManagerTab) => void
  markSkillImported: (sessionId: string, skillId: string, dirName: string) => void
  unmarkSkillImported: (sessionId: string, skillId: string) => void
  markSkillsUploadedLocally: (sessionId: string, skillIds: string[]) => void
  unmarkSkillUploadedLocally: (sessionId: string, skillId: string) => void
}

export const useSolutionGenerateStore = create<SolutionGenerateState>()(
  persist(
    (set) => ({
  activeView: "flow",
  selectedResource: null,
  detailPanelOpen: false,
  activeWorkspaceTab: "solution",
  solutionTestSessionId: null,
  testSessionResetVersion: 0,
  resourceViewTab: "referenced",
  visualizationSubTab: "structure",
  resourceSearchQuery: "",
  skillManagerTab: "all",
  importedSkillsBySession: {},
  locallyUploadedSkillsBySession: {},

  setActiveView: (view: "markdown" | "flow") => {
    set({ activeView: view })
  },

  setSelectedResource: (resource: SelectedResource | null) => {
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

  setSolutionTestSessionId: (id: string | null) => {
    set({ solutionTestSessionId: id })
  },

  incrementTestSessionResetVersion: () => {
    set((state) => ({ testSessionResetVersion: state.testSessionResetVersion + 1 }))
  },

  setResourceViewTab: (tab: ResourceViewTab) => {
    set({ resourceViewTab: tab })
  },

  setVisualizationSubTab: (tab: VisualizationSubTab) => {
    set({ visualizationSubTab: tab })
  },

  setResourceSearchQuery: (query: string) => {
    set({ resourceSearchQuery: query })
  },

  setSkillManagerTab: (tab: SkillManagerTab) => {
    set({ skillManagerTab: tab })
  },

  markSkillImported: (sessionId, skillId, dirName) => {
    set((state) => {
      const sessionMap = state.importedSkillsBySession[sessionId] ?? {}
      return {
        importedSkillsBySession: {
          ...state.importedSkillsBySession,
          [sessionId]: { ...sessionMap, [skillId]: dirName },
        },
      }
    })
  },

  unmarkSkillImported: (sessionId, skillId) => {
    set((state) => {
      const sessionMap = state.importedSkillsBySession[sessionId]
      if (!sessionMap || !(skillId in sessionMap)) return state
      const nextSessionMap = { ...sessionMap }
      delete nextSessionMap[skillId]
      return {
        importedSkillsBySession: {
          ...state.importedSkillsBySession,
          [sessionId]: nextSessionMap,
        },
      }
    })
  },

  markSkillsUploadedLocally: (sessionId, skillIds) => {
    if (skillIds.length === 0) return
    set((state) => {
      const existing = state.locallyUploadedSkillsBySession[sessionId] ?? []
      // 保留顺序、去重、跳过已存在的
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

  unmarkSkillUploadedLocally: (sessionId, skillId) => {
    set((state) => {
      const existing = state.locallyUploadedSkillsBySession[sessionId]
      if (!existing || !existing.includes(skillId)) return state
      return {
        locallyUploadedSkillsBySession: {
          ...state.locallyUploadedSkillsBySession,
          [sessionId]: existing.filter((id) => id !== skillId),
        },
      }
    })
  },
    }),
    {
      // 只持久化本地上传的标记，其他运行时状态（activeWorkspaceTab、test session id 等）不持久化
      name: "blade-solution-generate-local-uploads",
      storage: createJSONStorage(() => localStorage),
      partialize: (state) => ({
        locallyUploadedSkillsBySession: state.locallyUploadedSkillsBySession,
      }),
    },
  ),
)

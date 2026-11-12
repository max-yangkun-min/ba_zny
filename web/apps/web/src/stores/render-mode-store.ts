import { create } from "zustand"

export type RenderMode = "developer" | "normal" | "lite"
export type SessionChatViewMode = "chat" | "trajectory"

export const RENDER_MODE_STORAGE_KEY = "blade-render-mode"
export const RENDER_MODE_QUERY_KEY = "render_mode"
export const VIEW_QUERY_KEY = "view"
export const SHOW_COMPOSER_STATS_STORAGE_KEY = "blade-ui:show-composer-stats"
export const SHOW_BUILTIN_SKILLS_STORAGE_KEY = "blade-ui:show-builtin-skills"

const isBrowser = typeof window !== "undefined"

export function parseRenderMode(value: string | null | undefined): RenderMode | null {
  if (value === "lite" || value === "normal" || value === "developer") return value
  if (value === "full") return "normal"
  return null
}

function readUrlForcesTrajectory(search = isBrowser ? window.location.search : ""): boolean {
  if (!search) return false
  const params = new URLSearchParams(search)
  if (params.get(VIEW_QUERY_KEY) === "trajectory") return true
  return parseRenderMode(params.get(RENDER_MODE_QUERY_KEY)) === "developer"
}

function readBooleanStorage(key: string, fallback = false): boolean {
  if (!isBrowser) return fallback
  try {
    const raw = localStorage.getItem(key)
    if (raw === "true") return true
    if (raw === "false") return false
  } catch {
    // Ignore storage access errors
  }
  return fallback
}

function writeBooleanStorage(key: string, value: boolean): void {
  if (!isBrowser) return
  try {
    localStorage.setItem(key, value ? "true" : "false")
  } catch {
    // Ignore storage access errors
  }
}

export interface RenderModeState {
  /**
   * 兼容保留的全局渲染模式字段（日常默认恒为 "normal"，全局三模式切换已下线；
   * 仅当 URL 携带 `?render_mode=developer` 或测试显式覆写时反映为 "developer"）。
   */
  renderMode: RenderMode
  urlForcesTrajectory: boolean
  awakenedTrajectoryBySession: Record<string, boolean>
  activeViewBySession: Record<string, SessionChatViewMode>
  showComposerStats: boolean
  showBuiltinSkills: boolean
  setRenderMode: (renderMode: RenderMode) => void
  setShowComposerStats: (enabled: boolean) => void
  setShowBuiltinSkills: (enabled: boolean) => void
  openSessionTrajectory: (sessionId: string) => void
  selectSessionView: (sessionId: string, view: SessionChatViewMode) => void
  closeSessionTrajectory: (sessionId: string) => void
}

export function isSessionTrajectoryAwakened(
  state: Pick<RenderModeState, "awakenedTrajectoryBySession" | "urlForcesTrajectory" | "renderMode">,
  sessionId: string | null | undefined,
): boolean {
  if (!sessionId) return false
  return Boolean(
    state.awakenedTrajectoryBySession[sessionId] ||
      state.urlForcesTrajectory ||
      state.renderMode === "developer",
  )
}

export function resolveSessionViewMode(
  state: Pick<
    RenderModeState,
    "activeViewBySession" | "awakenedTrajectoryBySession" | "urlForcesTrajectory" | "renderMode"
  >,
  sessionId: string | null | undefined,
): SessionChatViewMode {
  if (!sessionId) return "chat"
  const explicit = state.activeViewBySession[sessionId]
  if (explicit) return explicit
  if (state.urlForcesTrajectory || state.renderMode === "developer") return "trajectory"
  return "chat"
}

export function resolveSessionRenderMode(
  state: Pick<
    RenderModeState,
    "activeViewBySession" | "awakenedTrajectoryBySession" | "urlForcesTrajectory" | "renderMode"
  >,
  sessionId: string | null | undefined,
): RenderMode {
  return resolveSessionViewMode(state, sessionId) === "trajectory" ? "developer" : "normal"
}

export function resolveSkillVisibilityMode(
  state: Pick<RenderModeState, "showBuiltinSkills" | "renderMode">,
): RenderMode {
  return state.showBuiltinSkills || state.renderMode === "developer" ? "developer" : "normal"
}

export const useRenderModeStore = create<RenderModeState>()((set) => {
  const initialUrlTrajectory = readUrlForcesTrajectory()
  return {
    renderMode: initialUrlTrajectory ? "developer" : "normal",
    urlForcesTrajectory: initialUrlTrajectory,
    awakenedTrajectoryBySession: {},
    activeViewBySession: {},
    showComposerStats: readBooleanStorage(SHOW_COMPOSER_STATS_STORAGE_KEY, false),
    showBuiltinSkills: readBooleanStorage(SHOW_BUILTIN_SKILLS_STORAGE_KEY, false),
    setRenderMode: (renderMode) => {
      if (isBrowser) {
        try {
          localStorage.setItem(RENDER_MODE_STORAGE_KEY, renderMode)
        } catch {
          // Ignore storage access errors
        }
        const url = new URL(window.location.href)
        if (parseRenderMode(url.searchParams.get(RENDER_MODE_QUERY_KEY))) {
          url.searchParams.set(RENDER_MODE_QUERY_KEY, renderMode)
          window.history.replaceState(window.history.state, "", url)
        }
      }
      set({ renderMode })
    },
    setShowComposerStats: (enabled) => {
      writeBooleanStorage(SHOW_COMPOSER_STATS_STORAGE_KEY, enabled)
      set({ showComposerStats: enabled })
    },
    setShowBuiltinSkills: (enabled) => {
      writeBooleanStorage(SHOW_BUILTIN_SKILLS_STORAGE_KEY, enabled)
      set({ showBuiltinSkills: enabled })
    },
    openSessionTrajectory: (sessionId) => {
      if (!sessionId) return
      set((state) => ({
        awakenedTrajectoryBySession: {
          ...state.awakenedTrajectoryBySession,
          [sessionId]: true,
        },
        activeViewBySession: {
          ...state.activeViewBySession,
          [sessionId]: "trajectory",
        },
      }))
    },
    selectSessionView: (sessionId, view) => {
      if (!sessionId) return
      set((state) => ({
        awakenedTrajectoryBySession: {
          ...state.awakenedTrajectoryBySession,
          [sessionId]: true,
        },
        activeViewBySession: {
          ...state.activeViewBySession,
          [sessionId]: view,
        },
      }))
    },
    closeSessionTrajectory: (sessionId) => {
      if (!sessionId) return
      if (isBrowser) {
        const url = new URL(window.location.href)
        let changed = false
        if (url.searchParams.has(VIEW_QUERY_KEY)) {
          url.searchParams.delete(VIEW_QUERY_KEY)
          changed = true
        }
        if (parseRenderMode(url.searchParams.get(RENDER_MODE_QUERY_KEY)) === "developer") {
          url.searchParams.delete(RENDER_MODE_QUERY_KEY)
          changed = true
        }
        if (changed) {
          window.history.replaceState(window.history.state, "", url)
        }
      }
      set((state) => {
        const nextAwakened = { ...state.awakenedTrajectoryBySession }
        delete nextAwakened[sessionId]
        const nextActive = { ...state.activeViewBySession }
        delete nextActive[sessionId]
        return {
          urlForcesTrajectory: false,
          renderMode: state.renderMode === "developer" ? "normal" : state.renderMode,
          awakenedTrajectoryBySession: nextAwakened,
          activeViewBySession: nextActive,
        }
      })
    },
  }
})

export function syncRenderModeFromUrl(search = isBrowser ? window.location.search : "") {
  if (!isBrowser) return
  const urlForcesTrajectory = readUrlForcesTrajectory(search)
  useRenderModeStore.setState({
    urlForcesTrajectory,
    renderMode: urlForcesTrajectory ? "developer" : "normal",
  })
}

if (isBrowser) {
  window.addEventListener("popstate", () => syncRenderModeFromUrl())
}

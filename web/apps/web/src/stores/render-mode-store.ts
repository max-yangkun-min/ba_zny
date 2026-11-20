import { create } from "zustand"

export type RenderMode = "developer" | "normal" | "lite"
export type SessionChatViewMode = "chat" | "trajectory"

export const RENDER_MODE_STORAGE_KEY = "blade-render-mode"
export const RENDER_MODE_QUERY_KEY = "render_mode"
export const DEVELOPER_VIEW_STORAGE_KEY = "blade-ui:developer-view"
export const VIEW_QUERY_KEY = "view"
export const SHOW_COMPOSER_STATS_STORAGE_KEY = "blade-ui:show-composer-stats"
export const SHOW_BUILTIN_SKILLS_STORAGE_KEY = "blade-ui:show-builtin-skills"

const isBrowser = typeof window !== "undefined"

export function parseRenderMode(value: string | null | undefined): RenderMode | null {
  if (value === "lite" || value === "normal" || value === "developer") return value
  if (value === "full") return "normal"
  return null
}

function readLegacyMode(): RenderMode | null {
  try {
    return isBrowser ? parseRenderMode(localStorage.getItem(RENDER_MODE_STORAGE_KEY)) : null
  } catch {
    return null
  }
}

function readUrlRenderMode(search = isBrowser ? window.location.search : ""): RenderMode | null {
  return parseRenderMode(new URLSearchParams(search).get(RENDER_MODE_QUERY_KEY))
}

function readUrlForcesTrajectory(search = isBrowser ? window.location.search : ""): boolean {
  if (!search) return false
  const params = new URLSearchParams(search)
  return params.get(VIEW_QUERY_KEY) === "trajectory"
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
  developerView: boolean
  legacyLite: boolean
  styleDetail: "normal" | "lite"
  urlRenderMode: RenderMode | null
  /** Detail preference is independent of the per-session trajectory view. */
  renderMode: RenderMode
  setDeveloperView: (enabled: boolean) => void
  urlForcesTrajectory: boolean
  awakenedTrajectoryBySession: Record<string, boolean>
  activeViewBySession: Record<string, SessionChatViewMode>
  showComposerStats: boolean
  showBuiltinSkills: boolean
  setShowComposerStats: (enabled: boolean) => void
  setShowBuiltinSkills: (enabled: boolean) => void
  openSessionTrajectory: (sessionId: string) => void
  selectSessionView: (sessionId: string, view: SessionChatViewMode) => void
  closeSessionTrajectory: (sessionId: string) => void
}

export function isSessionTrajectoryAwakened(
  state: Pick<RenderModeState, "awakenedTrajectoryBySession" | "urlForcesTrajectory">,
  sessionId: string | null | undefined,
): boolean {
  if (!sessionId) return false
  return Boolean(state.awakenedTrajectoryBySession[sessionId] || state.urlForcesTrajectory)
}

export function resolveSessionViewMode(
  state: Pick<
    RenderModeState,
    "activeViewBySession" | "awakenedTrajectoryBySession" | "urlForcesTrajectory"
  >,
  sessionId: string | null | undefined,
): SessionChatViewMode {
  if (!sessionId) return "chat"
  const explicit = state.activeViewBySession[sessionId]
  if (explicit) return explicit
  if (state.urlForcesTrajectory) return "trajectory"
  return "chat"
}

export function resolveSessionRenderMode(
  state: Pick<
    RenderModeState,
    "activeViewBySession" | "awakenedTrajectoryBySession" | "urlForcesTrajectory" | "renderMode"
  >,
  sessionId: string | null | undefined,
): RenderMode {
  return resolveSessionViewMode(state, sessionId) === "trajectory" ? "developer" : state.renderMode
}

export function resolveSkillVisibilityMode(
  state: Pick<RenderModeState, "showBuiltinSkills">,
): RenderMode {
  return state.showBuiltinSkills ? "developer" : "normal"
}

function effectiveMode(
  state: Pick<RenderModeState, "urlRenderMode" | "developerView" | "legacyLite" | "styleDetail">,
): RenderMode {
  return state.urlRenderMode ?? (
    state.developerView ? "developer" : state.legacyLite ? "lite" : state.styleDetail
  )
}

export const useRenderModeStore = create<RenderModeState>()((set) => {
  const detail = {
    developerView: readBooleanStorage(DEVELOPER_VIEW_STORAGE_KEY),
    legacyLite: readLegacyMode() === "lite",
    styleDetail: "normal" as const,
    urlRenderMode: readUrlRenderMode(),
  }
  return {
    ...detail,
    renderMode: effectiveMode(detail),
    setDeveloperView: (enabled) => {
      writeBooleanStorage(DEVELOPER_VIEW_STORAGE_KEY, enabled)
      set((state) => ({
        developerView: enabled,
        renderMode: effectiveMode({ ...state, developerView: enabled }),
      }))
    },
    urlForcesTrajectory: readUrlForcesTrajectory(),
    awakenedTrajectoryBySession: {},
    activeViewBySession: {},
    showComposerStats: readBooleanStorage(SHOW_COMPOSER_STATS_STORAGE_KEY, false),
    showBuiltinSkills: readBooleanStorage(SHOW_BUILTIN_SKILLS_STORAGE_KEY, false),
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
        if (url.searchParams.has(VIEW_QUERY_KEY)) {
          url.searchParams.delete(VIEW_QUERY_KEY)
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
          awakenedTrajectoryBySession: nextAwakened,
          activeViewBySession: nextActive,
        }
      })
    },
  }
})

export function syncRenderModeFromUrl(search = isBrowser ? window.location.search : "") {
  if (!isBrowser) return
  const urlRenderMode = readUrlRenderMode(search)
  useRenderModeStore.setState((state) => ({
    urlForcesTrajectory: readUrlForcesTrajectory(search),
    urlRenderMode,
    renderMode: effectiveMode({ ...state, urlRenderMode }),
  }))
}

/** Changing styles clears the supported legacy lite override, not other local preferences. */
export function applyStyleDetail(detail: "normal" | "lite", changed = false) {
  if (changed && isBrowser) {
    try {
      if (readLegacyMode() === "lite") localStorage.removeItem(RENDER_MODE_STORAGE_KEY)
    } catch {
      // Ignore storage access errors
    }
  }
  useRenderModeStore.setState((state) => {
    const legacyLite = changed ? false : state.legacyLite
    return {
      styleDetail: detail,
      legacyLite,
      renderMode: effectiveMode({ ...state, styleDetail: detail, legacyLite }),
    }
  })
}

if (isBrowser) {
  window.addEventListener("popstate", () => syncRenderModeFromUrl())
}

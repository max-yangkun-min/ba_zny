import { create } from "zustand"
import { useLayoutEffect } from "react"

interface SessionSurfaceRegistryState {
  headerMenuCountBySession: Record<string, number>
  actionDialogsCountBySession: Record<string, number>
  adjustHeaderMenu: (sessionId: string, delta: 1 | -1) => void
  adjustActionDialogs: (sessionId: string, delta: 1 | -1) => void
}

function adjustCount(
  map: Record<string, number>,
  sessionId: string,
  delta: 1 | -1,
): Record<string, number> {
  const nextCount = Math.max(0, (map[sessionId] ?? 0) + delta)
  if (nextCount === (map[sessionId] ?? 0)) return map
  const next = { ...map }
  if (nextCount === 0) {
    delete next[sessionId]
  } else {
    next[sessionId] = nextCount
  }
  return next
}

export const useSessionSurfaceRegistry = create<SessionSurfaceRegistryState>()((set) => ({
  headerMenuCountBySession: {},
  actionDialogsCountBySession: {},
  adjustHeaderMenu: (sessionId, delta) => {
    if (!sessionId) return
    set((state) => ({
      headerMenuCountBySession: adjustCount(state.headerMenuCountBySession, sessionId, delta),
    }))
  },
  adjustActionDialogs: (sessionId, delta) => {
    if (!sessionId) return
    set((state) => ({
      actionDialogsCountBySession: adjustCount(state.actionDialogsCountBySession, sessionId, delta),
    }))
  },
}))

export function useRegisterHeaderSessionMenu(sessionId: string | null | undefined, enabled = true) {
  useLayoutEffect(() => {
    if (!sessionId || !enabled) return
    useSessionSurfaceRegistry.getState().adjustHeaderMenu(sessionId, 1)
    return () => {
      useSessionSurfaceRegistry.getState().adjustHeaderMenu(sessionId, -1)
    }
  }, [sessionId, enabled])
}

export function useRegisterSessionActionDialogs(
  sessionId: string | null | undefined,
  enabled = true,
) {
  useLayoutEffect(() => {
    if (!sessionId || !enabled) return
    useSessionSurfaceRegistry.getState().adjustActionDialogs(sessionId, 1)
    return () => {
      useSessionSurfaceRegistry.getState().adjustActionDialogs(sessionId, -1)
    }
  }, [sessionId, enabled])
}

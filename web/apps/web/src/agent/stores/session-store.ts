import { composerChannels, resetInputCaches } from "@blade-hq/agent-react/internal"
import { create } from "zustand"
import type { ModeId } from "../schemas/session"
import { setSessionWorkspaceRootAccessor } from "../lib/session-workspace-root"
import { getCachedSessionDetail } from "../runtime/session-cache"
import { sessionRegistry } from "../runtime/session-registry"
import { useSessionState } from "../runtime/use-agent-session"
import { useCardStateStore } from "./card-state-store"
import { createClientActions, type ClientAwareState } from "./client-aware"
import { useUiBridgeStore } from "./ui-bridge-store"
import { useUiStore } from "./ui-store"

export type SessionMode = ModeId
const DEFAULT_SESSION_MODE: SessionMode = "executing"

interface SessionUiState extends ClientAwareState {
  activeSessionId: string | null
  modeOverrides: Record<string, SessionMode>

  setActiveSession: (id: string) => void
  clearActiveSession: () => void
  setMode: (sessionId: string, mode: SessionMode) => void
  clearModeOverride: (sessionId: string) => void
  togglePlanningMode: (sessionId: string) => void
  setRewindDraft: (sessionId: string, text: string | null) => void
  reset: () => void
}

export const useSessionStore = create<SessionUiState>()((set, get) => ({
  ...createClientActions(set),
  activeSessionId: null,
  modeOverrides: {},

  setActiveSession: (id) => {
    const previous = get().activeSessionId
    if (previous !== id) {
      if (useUiStore.getState().browserSelectedSessionId !== id) {
        useUiStore.getState().clearBrowserSelection()
      }
      if (previous) {
        useUiBridgeStore.getState().clearSession(previous)
        sessionRegistry.get(previous)?.cancelPendingLocate()
      }
      useUiStore.getState().clearArtifacts()
      useCardStateStore.getState().clearAllStates()
      set({ activeSessionId: id })
    }
    sessionRegistry.retain(id)
  },

  clearActiveSession: () => {
    const previous = get().activeSessionId
    useUiStore.getState().clearBrowserSelection()
    if (previous) useUiBridgeStore.getState().clearSession(previous)
    set({ activeSessionId: null })
  },

  setMode: (sessionId, mode) => {
    set((state) => ({ modeOverrides: { ...state.modeOverrides, [sessionId]: mode } }))
  },

  clearModeOverride: (sessionId) => {
    set((state) => {
      if (!(sessionId in state.modeOverrides)) return state
      const { [sessionId]: _dropped, ...rest } = state.modeOverrides
      return { modeOverrides: rest }
    })
  },

  togglePlanningMode: (sessionId) => {
    const next = getSessionMode(sessionId) === "executing" ? "planning" : "executing"
    get().setMode(sessionId, next)
  },

  setRewindDraft: (sessionId, text) => {
    composerChannels.setRewindDraft(sessionId, text)
  },

  reset: () => {
    useUiStore.getState().clearBrowserSelection()
    const client = get()._client
    client?.hub.disposeAll()
    sessionRegistry.reset()
    composerChannels.reset()
    if (client) resetInputCaches(client)
    set({ activeSessionId: null, modeOverrides: {} })
  },
}))

export function getSessionMode(sessionId: string): SessionMode {
  return (
    useSessionStore.getState().modeOverrides[sessionId] ??
    sessionRegistry.get(sessionId)?.getState().mode ??
    DEFAULT_SESSION_MODE
  )
}

export function useSessionMode(sessionId: string | null | undefined): SessionMode {
  const override = useSessionStore((state) => (sessionId ? state.modeOverrides[sessionId] : undefined))
  const serverMode = useSessionState(sessionId, (state) => state.mode)
  return override ?? serverMode ?? DEFAULT_SESSION_MODE
}

setSessionWorkspaceRootAccessor((sessionId) => getCachedSessionDetail(sessionId)?.workspace_path ?? null)

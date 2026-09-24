/**
 * 会话相关的纯 UI 状态：当前显示哪个会话、用户手选的下一条消息模式、回溯草稿。
 *
 * 会话运行状态（消息、流式、队列、历史窗口、回放……）归 agent-client 的 AgentSession（见 agent/runtime/），
 * 会话列表与详情归 React Query（agent/runtime/session-cache.ts）。这里不再缓存任何服务端数据。
 */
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
  /**
   * 用户手选的下一条消息模式。服务端模式（AgentSession 的 mode）一变就清掉（见 session-effects），
   * 有效模式 = 手选值 ?? 服务端模式 ?? executing，与旧实现「后写者生效」一致。
   */
  modeOverrides: Record<string, SessionMode>
  rewindDrafts: Record<string, string>

  /** 切到某个会话：清理上一个会话的界面残留，把它放进运行时保留区（切回不重拉历史）。 */
  setActiveSession: (id: string) => void
  clearActiveSession: () => void
  setMode: (sessionId: string, mode: SessionMode) => void
  clearModeOverride: (sessionId: string) => void
  togglePlanningMode: (sessionId: string) => void
  setRewindDraft: (sessionId: string, text: string | null) => void
  /** 换身份：清掉界面状态与运行时持有的全部会话。 */
  reset: () => void
}

export const useSessionStore = create<SessionUiState>()((set, get) => ({
  ...createClientActions(set),
  activeSessionId: null,
  modeOverrides: {},
  rewindDrafts: {},

  setActiveSession: (id) => {
    const previous = get().activeSessionId
    if (previous !== id) {
      // 路由指定浏览器页签时，子组件可能先为目标会话记录选择，随后才到这里；只清掉旧会话的选择。
      if (useUiStore.getState().browserSelectedSessionId !== id) {
        useUiStore.getState().clearBrowserSelection()
      }
      if (previous) {
        useUiBridgeStore.getState().clearSession(previous)
        // 上一个会话的在途定位当场中止：它还占着那个会话的替换队列，切回时首屏会排在它后面。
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
    set((state) => {
      if (text == null) {
        const { [sessionId]: _dropped, ...rest } = state.rewindDrafts
        return { rewindDrafts: rest }
      }
      return { rewindDrafts: { ...state.rewindDrafts, [sessionId]: text } }
    })
  },

  reset: () => {
    useUiStore.getState().clearBrowserSelection()
    get()._client?.hub.disposeAll()
    sessionRegistry.reset()
    set({ activeSessionId: null, modeOverrides: {}, rewindDrafts: {} })
  },
}))

/** 下一条消息用的模式（非 React）。 */
export function getSessionMode(sessionId: string): SessionMode {
  return (
    useSessionStore.getState().modeOverrides[sessionId] ??
    sessionRegistry.get(sessionId)?.getState().mode ??
    DEFAULT_SESSION_MODE
  )
}

/** 下一条消息用的模式（React）。 */
export function useSessionMode(sessionId: string | null | undefined): SessionMode {
  const override = useSessionStore((state) => (sessionId ? state.modeOverrides[sessionId] : undefined))
  const serverMode = useSessionState(sessionId, (state) => state.mode)
  return override ?? serverMode ?? DEFAULT_SESSION_MODE
}

// 文件预览用工作目录把绝对路径归一成相对路径，好让同一个文件只开一个页签。
setSessionWorkspaceRootAccessor((sessionId) => getCachedSessionDetail(sessionId)?.workspace_path ?? null)

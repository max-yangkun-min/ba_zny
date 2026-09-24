/**
 * AgentSession 一侧的薄适配器：用真实的 SessionHub + AgentSession，只把 socket 与 REST 换成 FakeServer。
 * 导出统一的 RuntimeSnapshot，供一致性测试比对。
 */
import { BladeClient } from "../../../src/blade-client"
import type { AgentSession } from "../../../src/session/agent-session"
import type { SessionState } from "../../../src/session/state"
import { SessionHub } from "../../../src/session/hub"
import {
  canonical,
  type FakeServer,
  normalizeMessages,
  normalizeQueue,
  type QueueView,
  type RuntimeAdapter,
  SEMANTIC_FIELDS,
  type SemanticField,
  type SemanticView,
} from "./harness"

export type AgentSessionSnapshot = SemanticView & {
  messages: Record<string, unknown[]>
  isStreaming: boolean
  queue: QueueView | null
}

export function createAgentSessionAdapter(): RuntimeAdapter<AgentSessionSnapshot> & {
  /** 原始会话状态（内置 Web 一侧用它算 MessageList 渲染计划）。 */
  state(): SessionState
} {
  let session: AgentSession | null = null
  return {
    async open(server: FakeServer) {
      const client = {
        options: { baseUrl: "http://fixture.local" },
        requestCommand: BladeClient.prototype.requestCommand,
        socket: () => server.socket,
        sessions: {
          getSessionTurnsPage: async (
            _sessionId: string,
            query?: { before?: string; fromEntryId?: string },
          ) => {
            const page = await server.fetchTurnsPage(query ?? {})
            return { turns: page.turns, nextBefore: page.next_before, currentMode: page.current_mode }
          },
          getSessionTurnCommands: async () => [],
          getSessionTurnIndex: async (sessionId: string) => ({ sessionId, items: [] }),
          getSession: async () => ({ status: server.sessionStatus(), replay_state: null, viewer_role: "owner" }),
        },
      } as unknown as BladeClient
      session = await new SessionHub(client).connect(server.sessionId)
    },
    snapshot() {
      if (!session) throw new Error("会话尚未打开")
      const state = session.getState()
      const view = {} as Record<SemanticField, unknown>
      // 按 SEMANTIC_FIELDS 逐个导出：SessionState 的字段直接取，只有 messages / queue 走专门的归一化。
      for (const field of SEMANTIC_FIELDS) view[field] = canonical(state[field])
      return {
        ...view,
        messages: normalizeMessages(state.messages),
        isStreaming: state.isStreaming,
        queue: normalizeQueue(state.queue),
      }
    },
    state() {
      if (!session) throw new Error("会话尚未打开")
      return session.getState()
    },
    async loadOlder() {
      if (!session) throw new Error("会话尚未打开")
      const cursor = session.getState().nextBefore
      if (!cursor) return null
      await session.loadOlderHistory()
      return cursor
    },
    dispose() {
      session?.dispose()
      session = null
    },
  }
}

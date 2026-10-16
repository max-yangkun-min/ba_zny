import { type AgentSession, createInitialSessionState, type SessionState } from "@blade-hq/agent-client/internal"
import type { ReactNode } from "react"
import type { Root } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import type { BladeClient } from "@blade-hq/agent-client"
import { BladeProvider } from "../../src/context"
import type { BladeHost } from "../../src/host"
import {
  type ChatEnvironment,
  ChatEnvironmentProvider,
  type ChatRenderMode,
} from "../../src/chat/runtime/environment"
import { type SessionSource, SessionSourceProvider } from "../../src/chat/runtime/session-source"

const sessions = new Map<string, AgentSession>()
const listeners = new Set<() => void>()
const planRevisions = new Map<string, number>()
const loadingSessions = new Set<string>()

function notify() {
  for (const listener of [...listeners]) listener()
}

export const testSessionSource: SessionSource = {
  subscribe(listener) {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },
  getSession: (sessionId) => (sessionId ? sessions.get(sessionId) : undefined),
  isHistoryLoading: (sessionId) => (sessionId ? loadingSessions.has(sessionId) : false),
  planRevealRevision: (sessionId) => (sessionId ? (planRevisions.get(sessionId) ?? 0) : 0),
}

export interface FakeSession {
  session: AgentSession
  update: (patch: Partial<SessionState>) => void
  dispose: () => void
}

export function registerFakeSession(
  sessionId: string,
  initial: Partial<SessionState> = {},
  methods: Partial<Record<keyof AgentSession, unknown>> = {},
): FakeSession {
  let state: SessionState = { ...createInitialSessionState(sessionId), ...initial }
  const sessionListeners = new Set<() => void>()
  const session = {
    sessionId,
    on: () => () => {},
    loadTurnIndex: async () => [],
    locateEntry: async () => false,
    cancelPendingLocate: () => {},
    send: async () => true,
    stop: async () => ({}),
    ...methods,
    getState: () => state,
    subscribe: (listener: () => void) => {
      sessionListeners.add(listener)
      return () => {
        sessionListeners.delete(listener)
      }
    },
  } as unknown as AgentSession
  sessions.set(sessionId, session)
  notify()
  return {
    session,
    update: (patch) => {
      state = { ...state, ...patch }
      for (const listener of [...sessionListeners]) listener()
    },
    dispose: () => {
      if (sessions.get(sessionId) === session) sessions.delete(sessionId)
      notify()
    },
  }
}

export function setPlanRevealRevision(sessionId: string, revision: number): void {
  planRevisions.set(sessionId, revision)
  notify()
}

export function setHistoryLoading(sessionId: string, loading: boolean): void {
  if (loading) loadingSessions.add(sessionId)
  else loadingSessions.delete(sessionId)
  notify()
}

const DEFAULT_ENVIRONMENT: ChatEnvironment = {
  openToolPreview: () => {},
  openPlanPanel: () => {},
}
const DEFAULT_HOST: BladeHost = {
  openWorkspaceFile: () => {},
  openPreview: () => {},
}
const testClient = {} as unknown as BladeClient

let environment: ChatEnvironment = DEFAULT_ENVIRONMENT
let host: BladeHost = DEFAULT_HOST

export function setTestEnvironment(next: ChatEnvironment): void {
  environment = { ...DEFAULT_ENVIRONMENT, ...next }
}

export function setTestHost(next: BladeHost): void {
  host = next
}

export function resetTestEnvironment(): void {
  environment = DEFAULT_ENVIRONMENT
  host = DEFAULT_HOST
}

export function setTestRenderMode(renderMode: ChatRenderMode): void {
  environment = { ...environment, renderMode }
}

export function ChatTestProviders({ children }: { children: ReactNode }) {
  return (
    <BladeProvider client={testClient} host={host}>
      <SessionSourceProvider source={testSessionSource}>
        <ChatEnvironmentProvider value={environment}>{children}</ChatEnvironmentProvider>
      </SessionSourceProvider>
    </BladeProvider>
  )
}

export function renderChat(root: Root, ui: ReactNode): void {
  root.render(<ChatTestProviders>{ui}</ChatTestProviders>)
}

export function renderChatStatic(ui: ReactNode): string {
  return renderToStaticMarkup(<ChatTestProviders>{ui}</ChatTestProviders>)
}

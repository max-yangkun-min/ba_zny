/**
 * 聊天组件单测的装配：组件经 SessionSourceProvider 读会话、经 ChatEnvironmentProvider 读渲染模式等，
 * 这里给一份全局可改的会话来源与环境，测试用 `registerFakeSession` 登记手写的会话状态，
 * 用 `renderChat` / `renderChatStatic` 渲染（自动套上两个 Provider）。
 */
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

/** 测试用会话来源：登记表语义（按 sessionId 取实例）。 */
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
  /** 登记进去的实例；`methods` 里传入的动作（如 locateEntry）挂在它上面，可直接断言。 */
  session: AgentSession
  /** 改状态并通知订阅方（相当于 SDK 收到事件后的一次更新）。 */
  update: (patch: Partial<SessionState>) => void
  dispose: () => void
}

/** 把一份手写的会话状态登记成会话实例（只实现 getState / subscribe 与传入的动作）。 */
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
    // 列表挂载时会拉导航目录、在改选发言时作废在途定位：默认给空实现，用例按需覆盖。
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

/** 默认环境与宿主：跟内置 Web 一样提供预览 / 计划面板 / 打开文件等动作，入口才会渲染出来。 */
const DEFAULT_ENVIRONMENT: ChatEnvironment = {
  openToolPreview: () => {},
  openPlanPanel: () => {},
}
const DEFAULT_HOST: BladeHost = {
  openWorkspaceFile: () => {},
  openPreview: () => {},
}
// 聊天组件本身不直接调 client；个别需要 client 的用例在内层自己套 BladeProvider。
const testClient = {} as unknown as BladeClient

let environment: ChatEnvironment = DEFAULT_ENVIRONMENT
let host: BladeHost = DEFAULT_HOST

/** 改测试环境（渲染模式、虚拟列表桩等），在默认环境上合并；对之后的渲染生效。 */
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

import { AgentSession, type BladeClient, type ResultFeedback, type TurnProjection } from "@blade-hq/agent-client/internal"
import { render } from "@testing-library/react"
import type { ReactNode } from "react"
import { BladeProvider } from "../src/context"

let idCounter = 0

/** 构造一条最小可用的 TurnProjection（字段对齐 agent-client tests/factories）。 */
export function makeTurn(overrides: Partial<TurnProjection> = {}): TurnProjection {
  idCounter += 1
  const turnId = overrides.turn_id ?? `turn-${idCounter}`
  return {
    id: turnId,
    sequence: idCounter,
    turn_id: turnId,
    loop_id: "root",
    role: "assistant",
    status: "completed",
    blocks: [],
    tool_calls: [],
    model: null,
    usage: null,
    duration_ms: 0,
    ...overrides,
  }
}

interface FakeClientOptions {
  hasToken?: boolean
  turns?: TurnProjection[]
  /** 换成自建的会话（例如带 runtime 的真实会话），不用默认的静态会话。 */
  session?: AgentSession
  login?: () => Promise<unknown>
  buildAuthedUrl?: (path: string) => string
  downloadFile?: (sessionId: string, path: string, name?: string) => Promise<void>
  listResultFeedback?: (sessionId: string) => Promise<ResultFeedback[]>
  putResultFeedback?: BladeClient["sessions"]["putResultFeedback"]
}

/**
 * 构造测试用的假 client：hub.connect 直接返回 AgentSession.fromTurns
 * 的静态会话，绕过网络与 Socket.IO。
 */
export function makeFakeClient(options: FakeClientOptions = {}): BladeClient {
  const {
    hasToken = true,
    session: explicitSession,
    turns = [],
    login,
    buildAuthedUrl,
    downloadFile,
    listResultFeedback,
    putResultFeedback,
  } = options
  const fake = {
    options: { baseUrl: "https://blade.example.com" },
    hasToken: () => hasToken,
    login: login ?? (async () => ({ token: "test-token" })),
    buildAuthedUrl:
      buildAuthedUrl ??
      ((path: string) => `https://blade.example.com${path}?token=test-token`),
    sessions: {
      create: async () => AgentSession.fromTurns("created-session", turns),
      // ChatView 自带回放处理，会查这个会话能不能当回放来源
      getReplayPreview: async (sessionId: string) => ({
        session_id: sessionId,
        supported: true,
        reason: null,
      }),
      downloadFile: downloadFile ?? (async () => undefined),
      listResultFeedback: listResultFeedback ?? (async () => []),
      putResultFeedback:
        putResultFeedback ??
        (async (
          sessionId: string,
          assistantEntryId: string,
          body: { helpful: boolean; reason?: string | null },
        ) => ({
          session_id: sessionId,
          assistant_entry_id: assistantEntryId,
          surface: "chat",
          project_id: null,
          helpful: body.helpful,
          reason: body.reason ?? null,
          created_at: "2026-08-12T00:00:00Z",
          updated_at: "2026-08-12T00:00:00Z",
        })),
    },
    hub: {
      connect: async (
        sessionId: string,
        options?: { setup?: (session: AgentSession) => void },
      ) => {
        const session = explicitSession ?? AgentSession.fromTurns(sessionId, turns)
        options?.setup?.(session)
        return session
      },
    },
  }
  return fake as unknown as BladeClient
}

/** 在 BladeProvider 里渲染被测组件（结果通过 screen 查询）。 */
export function renderWithClient(ui: ReactNode, client: BladeClient): void {
  render(<BladeProvider client={client}>{ui}</BladeProvider>)
}

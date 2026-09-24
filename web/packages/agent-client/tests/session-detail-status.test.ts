import { describe, expect, it, vi } from "vitest"
import type { SessionStatus } from "../src/schemas/session"
import { AgentSession, type SessionRuntime } from "../src/session/agent-session"

/**
 * 会话详情请求在途时，实时事件可能改变 status：详情里的 status 只能在请求期间 status
 * 一次都没变过时写入。running → 终态 → running（排队的下一轮紧接着开跑）这种来回，
 * 值相同但已经变过，旧详情不能把正在运行的会话改回终态。
 */

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function makeRuntime(fetchSessionInfo: SessionRuntime["fetchSessionInfo"]): SessionRuntime {
  return {
    emitEvent: vi.fn(),
    emitWithAck: vi.fn(async () => ({})),
    ensureConnected: vi.fn(),
    fetchTurnIndex: vi.fn(async (sessionId: string) => ({ sessionId, items: [] })),
    fetchTurnsPage: vi.fn(async () => ({ turns: [], nextBefore: null, currentMode: "executing" as const })),
    fetchCommands: vi.fn(async () => []),
    fetchSessionInfo,
    updateReplay: vi.fn(async () => null),
    listDir: vi.fn(async () => []),
    countFiles: vi.fn(async () => 0),
    downloadFile: vi.fn(async () => undefined),
    attachAppCli: vi.fn(async (_sessionId, definition) => ({
      command: definition.command,
      runtime: definition.runtime,
      digest: "test",
    })),
    onDispose: vi.fn(() => true),
  }
}

type DetailSync = { syncSessionFromDetail(): Promise<void> }

describe("会话详情里的 status 写入", () => {
  it("请求期间 status 没变过：用详情里的状态（已结束的会话不再是 null）", async () => {
    const detail = deferred<{ status?: SessionStatus }>()
    const session = new AgentSession("s1", makeRuntime(() => detail.promise), "connected")
    const pending = (session as unknown as DetailSync).syncSessionFromDetail()
    detail.resolve({ status: "completed" })
    await pending
    expect(session.getState().status).toBe("completed")
  })

  it("请求期间 running → 终态 → running：旧详情不覆盖正在运行的会话", async () => {
    const detail = deferred<{ status?: SessionStatus }>()
    const session = new AgentSession("s1", makeRuntime(() => detail.promise), "connected")
    session._handleChatStart()
    const pending = (session as unknown as DetailSync).syncSessionFromDetail()
    // 旧的一轮结束，排队的下一轮紧接着开始；详情拍到的是中间那个终态
    session._handleChatEnd({ status: "completed" })
    session._handleChatStart()
    detail.resolve({ status: "completed" })
    await pending
    expect(session.getState().status).toBe("running")
  })

  it("重连落在两轮排队任务之间：本地仍是 running，新一轮 chat:start 同值也算更新", async () => {
    const detail = deferred<{ status?: SessionStatus }>()
    const session = new AgentSession("s1", makeRuntime(() => detail.promise), "connected")
    session._handleChatStart()
    // 断线错过了上一轮的 chat:end；重连应答说不在运行，只清流式标记，status 仍是 running
    session._applyRunningState(false)
    const pending = (session as unknown as DetailSync).syncSessionFromDetail()
    // 排队的下一轮开始：status 值不变，但这是比详情更新的实时状态
    session._handleChatStart()
    detail.resolve({ status: "completed" })
    await pending
    expect(session.getState().status).toBe("running")
  })

  it("重连应答说不在运行、之后没有新事件：详情里的终态照常写入（#3076）", async () => {
    const detail = deferred<{ status?: SessionStatus }>()
    const session = new AgentSession("s1", makeRuntime(() => detail.promise), "connected")
    session._handleChatStart()
    const pending = (session as unknown as DetailSync).syncSessionFromDetail()
    session._applyRunningState(false)
    detail.resolve({ status: "completed" })
    await pending
    expect(session.getState().status).toBe("completed")
  })
})

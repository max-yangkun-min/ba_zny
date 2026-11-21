import { describe, expect, it, vi } from "vitest"
import { isReadOnlySession } from "../src/session/state"
import type { SessionStatus } from "../src/schemas/session"
import { AgentSession, type SessionRuntime } from "../src/session/agent-session"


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
  it("保留子会话归属和业务名，并识别所有者只读权限", async () => {
    const runtime = makeRuntime(async () => ({
      status: "completed", viewer_role: "owner", parent_session_id: "parent",
      subagent_name: "/root/财务口径核对", subagent_readonly: true,
    }))
    const session = new AgentSession("child", runtime, "connected")
    await (session as unknown as DetailSync).syncSessionFromDetail()
    expect(session.getState()).toMatchObject({
      parentSessionId: "parent", subagentName: "/root/财务口径核对", subagentReadonly: true,
    })
    expect(isReadOnlySession(session.getState())).toBe(true)
  })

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
    session._applyRunningState(false)
    const pending = (session as unknown as DetailSync).syncSessionFromDetail()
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

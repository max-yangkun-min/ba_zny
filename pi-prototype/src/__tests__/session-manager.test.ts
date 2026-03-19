import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const sqliteStores = vi.hoisted(
  () =>
    new Map<
      string,
      {
        sessions: Array<{
          id: string
          user_id: string
          intent: string
          status: string
          created_at: string
          updated_at: string
          plan_summary: string | null
        }>
      }
    >(),
)

const testState = vi.hoisted(() => {
  type Deferred<T> = {
    promise: Promise<T>
    resolve: (value: T | PromiseLike<T>) => void
    reject: (reason?: unknown) => void
  }

  const createDeferred = <T>(): Deferred<T> => {
    let resolve!: (value: T | PromiseLike<T>) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise
      reject = rejectPromise
    })
    return { promise, resolve, reject }
  }

  return {
    createDeferred,
    initGate: createDeferred<void>(),
    promptGate: createDeferred<void>(),
    createRootSessionCalls: 0,
    inputHandler:
      undefined as
        | ((questions: Array<{ question: string; header: string; multiSelect: boolean; options: unknown[] }>) => Promise<string[]>)
        | undefined,
    reset() {
      this.initGate = createDeferred<void>()
      this.promptGate = createDeferred<void>()
      this.createRootSessionCalls = 0
      this.inputHandler = undefined
    },
  }
})

vi.mock("better-sqlite3", () => {
  class Statement {
    readonly #db: FakeDatabase
    readonly #sql: string

    constructor(db: FakeDatabase, sql: string) {
      this.#db = db
      this.#sql = sql
    }

    run(...args: unknown[]) {
      return this.#db.run(this.#sql, args)
    }

    get(...args: unknown[]) {
      return this.#db.get(this.#sql, args)
    }

    all(...args: unknown[]) {
      return this.#db.all(this.#sql, args)
    }
  }

  class FakeDatabase {
    readonly #store

    constructor(path: string) {
      const existing = sqliteStores.get(path)
      this.#store =
        existing ??
        {
          sessions: [],
        }
      sqliteStores.set(path, this.#store)
    }

    pragma() {}
    exec() {}

    prepare(sql: string) {
      return new Statement(this, sql)
    }

    run(sql: string, args: unknown[]) {
      if (sql.includes("INSERT INTO sessions")) {
        const [id, user_id, intent, status, created_at, updated_at, plan_summary] = args as [
          string,
          string,
          string,
          string,
          string,
          string,
          string | null,
        ]
        this.#store.sessions.push({
          id,
          user_id,
          intent,
          status,
          created_at,
          updated_at,
          plan_summary,
        })
        return { changes: 1 }
      }

      if (sql.includes("UPDATE sessions SET status")) {
        const [status, updated_at, plan_summary, id] = args as [string, string, string | null, string]
        const session = this.#store.sessions.find((item) => item.id === id)
        if (session) {
          session.status = status
          session.updated_at = updated_at
          session.plan_summary = plan_summary
        }
        return { changes: session ? 1 : 0 }
      }

      if (sql.includes("UPDATE sessions SET intent")) {
        const [intent, updated_at, id] = args as [string, string, string]
        const session = this.#store.sessions.find((item) => item.id === id)
        if (session) {
          session.intent = intent
          session.updated_at = updated_at
        }
        return { changes: session ? 1 : 0 }
      }

      if (sql.includes("DELETE FROM sessions")) {
        const [id] = args as [string]
        const before = this.#store.sessions.length
        this.#store.sessions = this.#store.sessions.filter((item) => item.id !== id)
        return { changes: before - this.#store.sessions.length }
      }

      return { changes: 0 }
    }

    get(sql: string, args: unknown[]) {
      if (sql.includes("FROM sessions WHERE id")) {
        const [id] = args as [string]
        return this.#store.sessions.find((session) => session.id === id)
      }

      return undefined
    }

    all(sql: string, args: unknown[]) {
      if (sql.includes("FROM sessions WHERE user_id")) {
        const [user_id] = args as [string]
        return this.#store.sessions.filter((session) => session.user_id === user_id)
      }
      return []
    }
  }

  return {
    default: FakeDatabase,
  }
})

vi.mock("../plan-mode.js", () => ({
  createPlanModeExtension: () => () => undefined,
}))

vi.mock("../ask-user-question.js", () => ({
  createAskUserQuestionExtension: (options: {
    inputHandler?: (questions: Array<{ question: string; header: string; multiSelect: boolean; options: unknown[] }>) => Promise<string[]>
  }) => {
    testState.inputHandler = options.inputHandler
    return () => undefined
  },
}))

vi.mock("../agent-manager.js", () => {
  class MockAgentManager {
    readonly sessionDir: string
    readonly skillClient: unknown

    constructor(options: { workspace: string; skillClient: unknown; sessionId: string }) {
      this.sessionDir = join(options.workspace, options.sessionId)
      this.skillClient = options.skillClient
    }

    async createRootSession() {
      testState.createRootSessionCalls += 1
      await testState.initGate.promise
      return {
        async prompt() {
          await testState.promptGate.promise
        },
      }
    }

    updateInteractPrefix() {}
    async dispose() {}
    async abortAgent() {}
    listBackgroundTasks() {
      return []
    }
  }

  return {
    AgentManager: MockAgentManager,
  }
})

import { SessionManager } from "../server/session-manager.js"

describe("session-manager", () => {
  const cleanups: Array<() => Promise<void>> = []

  beforeEach(() => {
    testState.reset()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it("deduplicates concurrent ensureAgentManager calls", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "session-manager-"))
    cleanups.push(async () => {
      await rm(workspace, { recursive: true, force: true })
    })

    const manager = new SessionManager({ workspace, skillClient: {} as never })
    const session = manager.createSession("user-1", "test")

    const first = manager.ensureAgentManager(session.id)
    const second = manager.ensureAgentManager(session.id)

    expect(testState.createRootSessionCalls).toBe(1)

    testState.initGate.resolve()
    testState.promptGate.resolve()

    const [left, right] = await Promise.all([first, second])
    expect(left).toBe(right)
    expect(testState.createRootSessionCalls).toBe(1)
  })

  it("prevents a second runPrompt after shared initialization begins running", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "session-manager-"))
    cleanups.push(async () => {
      await rm(workspace, { recursive: true, force: true })
    })

    const manager = new SessionManager({ workspace, skillClient: {} as never })
    const session = manager.createSession("user-1", "")

    const first = manager.runPrompt(session.id, { message: "first" })
    const second = manager.runPrompt(session.id, { message: "second" })

    testState.initGate.resolve()
    await Promise.resolve()

    const secondResult = await Promise.allSettled([second]).then((results) => results[0])
    expect(secondResult.status).toBe("rejected")
    expect(secondResult.status === "rejected" ? secondResult.reason : undefined).toMatchObject({
      message: "Session already has an active chat",
    })

    testState.promptGate.resolve()
    await expect(first).resolves.toEqual({ resumedInput: false })
    expect(testState.createRootSessionCalls).toBe(1)
  })

  it("reuses one answer for all askUserQuestion prompts", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "session-manager-"))
    cleanups.push(async () => {
      await rm(workspace, { recursive: true, force: true })
    })

    const manager = new SessionManager({ workspace, skillClient: {} as never })
    const session = manager.createSession("user-1", "test")

    testState.initGate.resolve()
    await manager.ensureAgentManager(session.id)

    expect(testState.inputHandler).toBeTypeOf("function")

    const answersPromise = testState.inputHandler!([
      { question: "Q1?", header: "Q1", multiSelect: false, options: [] },
      { question: "Q2?", header: "Q2", multiSelect: false, options: [] },
    ])

    expect(manager.isWaitingForInput(session.id)).toBe(true)
    expect(manager.getPendingQuestions(session.id)).toHaveLength(2)

    expect(manager.resolveInput(session.id, "统一回答")).toBe(true)
    await expect(answersPromise).resolves.toEqual(["统一回答", "统一回答"])
  })
})

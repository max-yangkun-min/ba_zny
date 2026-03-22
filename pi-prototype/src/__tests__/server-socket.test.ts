import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { Socket } from "socket.io-client"
import { io as createClient } from "socket.io-client"
import { afterEach, describe, expect, it, vi } from "vitest"
const sqliteStores = vi.hoisted(
  () =>
    new Map<
      string,
      {
        users: Array<{ id: string; username: string; password_hash: string; created_at: string }>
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
          users: [],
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
      if (sql.includes("INSERT INTO users")) {
        const [id, username, password_hash, created_at] = args as [string, string, string, string]
        if (this.#store.users.some((user) => user.username === username)) {
          throw new Error("UNIQUE constraint failed: users.username")
        }
        this.#store.users.push({ id, username, password_hash, created_at })
        return { changes: 1 }
      }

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
      if (sql.includes("FROM users WHERE username")) {
        const [username] = args as [string]
        return this.#store.users.find((user) => user.username === username)
      }

      if (sql.includes("FROM users WHERE id")) {
        const [id] = args as [string]
        const user = this.#store.users.find((item) => item.id === id)
        return user ? { id: user.id, username: user.username, created_at: user.created_at } : undefined
      }

      if (sql.includes("FROM sessions WHERE id")) {
        const [id] = args as [string]
        return this.#store.sessions.find((session) => session.id === id)
      }

      return undefined
    }

    all(sql: string, args: unknown[]) {
      if (sql.includes("FROM sessions WHERE user_id")) {
        const [user_id] = args as [string]
        return this.#store.sessions
          .filter((session) => session.user_id === user_id)
          .sort((left, right) => right.created_at.localeCompare(left.created_at))
      }
      return []
    }
  }

  return {
    default: FakeDatabase,
  }
})

import type { ActivityEvent, AgentManager } from "../agent-manager.js"
import { createApp } from "../server/app.js"
import type { PromptResult } from "../server/session-manager.js"
import type { BackgroundTaskInfo } from "../types.js"

describe("pi server Socket.IO", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    vi.restoreAllMocks()
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it("streams socket events and keeps REST history consistent", async () => {
    const { baseUrl, close, app } = await startServer()
    cleanups.push(close)

    const { token, userId } = await registerUser(baseUrl, "alice")
    const session = app.sessionManager.createSession(userId, "socket test")

    const sessionHandlers = new Set<(event: unknown) => void>()
    const activityHandlers = new Set<(event: ActivityEvent) => void>()
    const backgroundTask: BackgroundTaskInfo = {
      id: "bg-1",
      command: "pnpm",
      args: ["dev"],
      cwd: "/tmp/workspace",
      stdoutPath: "/tmp/stdout.log",
      stderrPath: "/tmp/stderr.log",
      status: "running",
      createdAt: "2026-03-19T10:00:00.000Z",
      startedAt: "2026-03-19T10:00:00.000Z",
      pid: 12345,
    }
    const historyEntries = [
      {
        id: "u1",
        type: "message",
        timestamp: "2026-03-19T10:00:00.000Z",
        message: { role: "user", content: "run" },
      },
      {
        id: "a1",
        type: "message",
        timestamp: "2026-03-19T10:00:01.000Z",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "thinking" },
            { type: "text", text: "hello" },
            {
              type: "tool_call",
              toolCall: {
                id: "tool-1",
                name: "start_background",
                input: { command: "pnpm" },
              },
            },
          ],
        },
      },
    ]
    const fakeSession = {
      state: {
        messages: [
          { role: "user", content: "run" },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "thinking" },
              { type: "text", text: "hello" },
              {
                type: "tool_call",
                toolCall: {
                  id: "tool-1",
                  name: "start_background",
                  input: { command: "pnpm" },
                },
              },
            ],
          },
        ],
      },
      subscribe(handler: (event: unknown) => void) {
        sessionHandlers.add(handler)
        return () => {
          sessionHandlers.delete(handler)
        }
      },
    }

    const fakeManager = {
      updateInteractPrefix() {},
      onActivity(handler: (event: ActivityEvent) => void) {
        activityHandlers.add(handler)
        return () => {
          activityHandlers.delete(handler)
        }
      },
      listBackgroundTasks() {
        return [backgroundTask]
      },
      listAgents() {
        return [
          {
            id: "child-1",
            parentId: "root",
            skillId: "demo/skill",
            task: "child task",
            workDir: "/tmp/child",
            status: "completed",
            createdAt: "2026-03-19T10:00:00.000Z",
            heliconeSessionId: session.id,
          },
        ]
      },
    } as unknown as AgentManager

    vi.spyOn(app.sessionManager, "ensureAgentManager").mockResolvedValue(fakeManager)
    vi.spyOn(app.sessionManager, "getRootSession").mockReturnValue(fakeSession as never)
    vi.spyOn(app.sessionManager, "getSessionEntries").mockReturnValue(historyEntries)
    const runPromptSpy = vi.spyOn(app.sessionManager, "runPrompt").mockImplementation(async (sessionId, options) => {
      expect(options).toMatchObject({ message: "run", mode: "planning" })
      await app.sessionManager.updateSessionStatus(sessionId, "running")
      emitSessionEvent(sessionHandlers, { type: "turn_start" })
      emitSessionEvent(sessionHandlers, {
        type: "message_update",
        assistantMessageEvent: { type: "thinking_delta", delta: "thinking" },
      })
      emitSessionEvent(sessionHandlers, {
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "hello" },
      })
      emitSessionEvent(sessionHandlers, {
        type: "message_update",
        assistantMessageEvent: {
          type: "toolcall_end",
          contentIndex: 0,
          toolCall: {
            id: "tool-1",
            name: "start_background",
            arguments: { command: "pnpm dev" },
          },
        },
      })
      emitSessionEvent(sessionHandlers, {
        type: "message_update",
        assistantMessageEvent: { type: "error", reason: "error" },
      })
      emitSessionEvent(sessionHandlers, {
        type: "tool_execution_end",
        toolCallId: "tool-1",
        toolName: "start_background",
        result: {
          content: [{ type: "text", text: JSON.stringify({ background_id: "bg-1" }) }],
        },
      })
      emitSessionEvent(sessionHandlers, {
        type: "tool_execution_start",
        toolCallId: "tool-2",
        toolName: "Write",
        args: {
          file_path: "notes.md",
          content: "# Hello",
        },
      })
      emitSessionEvent(sessionHandlers, {
        type: "tool_execution_end",
        toolCallId: "tool-2",
        toolName: "Write",
        result: { content: [{ type: "text", text: "created" }] },
      })
      const sessionRoot = app.sessionManager.getSessionFileRoot(sessionId)
      await mkdir(sessionRoot, { recursive: true })
      await writeFile(join(sessionRoot, "notes.md"), "# Hello\nUpdated", "utf8")
      emitSessionEvent(sessionHandlers, {
        type: "tool_execution_start",
        toolCallId: "tool-3",
        toolName: "edit",
        args: {
          file_path: "notes.md",
          old_string: "# Hello",
          new_string: "# Hello\nUpdated",
        },
      })
      emitSessionEvent(sessionHandlers, {
        type: "tool_execution_end",
        toolCallId: "tool-3",
        toolName: "edit",
        result: { content: [{ type: "text", text: "updated" }] },
      })
      emitActivity(activityHandlers, {
        type: "agent:start",
        agentId: "child-1",
        timestamp: Date.now(),
        task: "child task",
      })
      emitActivity(activityHandlers, {
        type: "agent:end",
        agentId: "child-1",
        timestamp: Date.now(),
        status: "completed",
      })
      backgroundTask.status = "completed"
      backgroundTask.finishedAt = "2026-03-19T10:00:02.000Z"
      emitSessionEvent(sessionHandlers, {
        type: "message_update",
        assistantMessageEvent: {
          type: "done",
          message: fakeSession.state.messages[1],
        },
      })
      await app.sessionManager.updateSessionStatus(sessionId, "completed")
      return { resumedInput: false } satisfies PromptResult
    })

    const socket = await connectSocket(baseUrl, token)
    cleanups.push(async () => {
      socket.disconnect()
    })

    const events = collectEvents(socket, [
      "session:status",
      "loop:turn",
      "llm:thinking:delta",
      "llm:content:delta",
      "system:error",
      "llm:tool_call:created",
      "tool:result:done",
      "bg:started",
      "bg:tasks_completed",
      "agent:start",
      "agent:end",
      "artifact:created",
      "artifact:updated",
      "llm:response:done",
      "chat:end",
    ])

    socket.emit("session:subscribe", { session_id: session.id })
    socket.emit("chat:send", { session_id: session.id, message: "run", mode: "planning" })
    await waitForEvent(events, "artifact:created")
    await waitForEvent(events, "artifact:updated")
    await waitForEvent(events, "chat:end")
    expect(runPromptSpy).toHaveBeenCalledWith(session.id, { message: "run", mode: "planning" })

    expect(events.map((event) => event.name)).toEqual(
      expect.arrayContaining([
        "session:status",
        "loop:turn",
        "llm:thinking:delta",
        "llm:content:delta",
        "system:error",
        "llm:tool_call:created",
        "tool:result:done",
        "bg:started",
        "bg:tasks_completed",
        "skill:start",
        "skill:end",
        "artifact:created",
        "artifact:updated",
        "llm:response:done",
        "chat:end",
      ]),
    )

    const finalResponse = events.find((event) => event.name === "llm:response:done")?.data as {
      content: string
      reasoning: string
      tool_calls: Array<{ id: string; function: { name: string; arguments: string } }>
    }
    expect(finalResponse.content).toBe("hello")
    expect(finalResponse.reasoning).toBe("thinking")
    expect(finalResponse.tool_calls).toEqual([
      {
        id: "tool-1",
        function: { name: "start_background", arguments: "{\"command\":\"pnpm\"}" },
      },
    ])
    expect(events.find((event) => event.name === "system:error")?.data).toEqual(
      expect.objectContaining({ message: "LLM response error" }),
    )
    expect(events.find((event) => event.name === "artifact:created")?.data).toEqual(
      expect.objectContaining({
        file_path: "notes.md",
        content_type: "markdown",
        title: "notes.md",
        content: "# Hello",
      }),
    )
    expect(events.find((event) => event.name === "artifact:updated")?.data).toEqual(
      expect.objectContaining({
        file_path: "notes.md",
        content_type: "markdown",
        title: "notes.md",
        content: "# Hello\nUpdated",
        old_string: "# Hello",
        new_string: "# Hello\nUpdated",
      }),
    )

    const historyResponse = await apiFetch(baseUrl, `/api/sessions/${session.id}/messages`, token)
    expect(historyResponse.status).toBe(200)
    expect(await historyResponse.json()).toEqual([
      expect.objectContaining({ role: "user", content: "run" }),
      expect.objectContaining({
        role: "assistant",
        content: "hello",
        reasoning: "thinking",
        tool_calls: [{ id: "tool-1", function: { name: "start_background", arguments: "{\"command\":\"pnpm\"}" } }],
      }),
    ])
  })

  it("rejects cross-user access and supports chat:stop", async () => {
    const { baseUrl, close, app } = await startServer()
    cleanups.push(close)

    const alice = await registerUser(baseUrl, "alice")
    const bob = await registerUser(baseUrl, "bob")
    const session = app.sessionManager.createSession(alice.userId, "secure session")

    const bobSocket = await connectSocket(baseUrl, bob.token)
    cleanups.push(async () => {
      bobSocket.disconnect()
    })
    const bobErrors = collectEvents(bobSocket, ["system:error"])
    bobSocket.emit("chat:send", { session_id: session.id, message: "run" })
    await waitForEvent(bobErrors, "system:error")
    expect(bobErrors.at(-1)?.data).toEqual({ message: "Session not found or access denied" })

    const aliceSocket = await connectSocket(baseUrl, alice.token)
    cleanups.push(async () => {
      aliceSocket.disconnect()
    })
    const abortSpy = vi.spyOn(app.sessionManager, "abortSession").mockResolvedValue(true)
    const aliceEvents = collectEvents(aliceSocket, ["chat:end"])
    aliceSocket.emit("session:subscribe", { session_id: session.id })
    aliceSocket.emit("chat:stop", { session_id: session.id })
    await waitForEvent(aliceEvents, "chat:end")
    expect(abortSpy).toHaveBeenCalledWith(session.id)
  })
})

async function startServer(): Promise<{
  app: ReturnType<typeof createApp>
  baseUrl: string
  close: () => Promise<void>
}> {
  const workspace = await mkdtemp(join(tmpdir(), "pi-server-socket-"))
  const app = createApp({ workspace })

  await new Promise<void>((resolvePromise, reject) => {
    app.server.once("error", reject)
    app.server.listen(0, "127.0.0.1", () => resolvePromise())
  })

  const address = app.server.address()
  if (!address || typeof address === "string") {
    throw new Error("Server address unavailable")
  }

  return {
    app,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      await new Promise<void>((resolvePromise, reject) => {
        app.server.close((error) => (error ? reject(error) : resolvePromise()))
      })
      await rm(workspace, { recursive: true, force: true })
    },
  }
}

async function registerUser(
  baseUrl: string,
  username: string,
): Promise<{ token: string; userId: string }> {
  const response = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: "secret" }),
  })
  const payload = (await response.json()) as {
    token: string
    user: { id: string; username: string }
  }
  return { token: payload.token, userId: payload.user.id }
}

async function connectSocket(baseUrl: string, token: string): Promise<Socket> {
  const socket = createClient(baseUrl, {
    transports: ["websocket"],
    auth: { token },
  })
  await new Promise<void>((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error("socket connect timeout")), 5000)
    socket.once("connect", () => {
      clearTimeout(timer)
      resolvePromise()
    })
    socket.once("connect_error", (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
  return socket
}

function collectEvents(socket: Socket, names: string[]) {
  const events: Array<{ name: string; data: unknown }> = []
  for (const name of names) {
    socket.on(name, (data) => {
      events.push({ name, data })
    })
  }
  return events
}

async function waitForEvent(
  events: Array<{ name: string; data: unknown }>,
  name: string,
): Promise<unknown> {
  const start = Date.now()
  while (Date.now() - start < 5000) {
    const matched = events.find((event) => event.name === name)
    if (matched) {
      return matched.data
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20))
  }
  throw new Error(`Timed out waiting for event ${name}`)
}

function emitSessionEvent(handlers: Set<(event: unknown) => void>, event: unknown): void {
  for (const handler of handlers) {
    handler(event)
  }
}

function emitActivity(handlers: Set<(event: ActivityEvent) => void>, event: ActivityEvent): void {
  for (const handler of handlers) {
    handler(event)
  }
}

async function apiFetch(baseUrl: string, path: string, token: string): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    headers: {
      authorization: `Bearer ${token}`,
    },
  })
}

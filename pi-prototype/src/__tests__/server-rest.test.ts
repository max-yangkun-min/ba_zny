import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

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

import { createApp } from "../server/app.js"

describe("pi server REST API", () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    vi.restoreAllMocks()
    while (cleanups.length > 0) {
      await cleanups.pop()?.()
    }
  })

  it("supports auth flow, session CRUD, and file path safety", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { baseUrl, close, workspace } = await startServer()
    cleanups.push(close)
    expect(warnSpy).toHaveBeenCalledWith("[pi-server] JWT secret is using the default development value")

    const register = await apiFetch(baseUrl, "/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ username: "alice", password: "secret" }),
    })
    expect(register.status).toBe(200)
    const auth = (await register.json()) as {
      token: string
      user: { id: string; username: string }
    }

    const unauthorized = await apiFetch(baseUrl, "/api/auth/me")
    expect(unauthorized.status).toBe(401)

    const me = await apiFetch(baseUrl, "/api/auth/me", {
      token: auth.token,
    })
    expect(me.status).toBe(200)
    expect(await me.json()).toEqual({ id: auth.user.id, username: "alice" })

    const created = await apiFetch(baseUrl, "/api/sessions", {
      method: "POST",
      token: auth.token,
      body: JSON.stringify({ intent: "build server layer" }),
    })
    const createdPayload = (await created.json()) as { session_id: string }
    expect(created.status).toBe(200)

    const list = await apiFetch(baseUrl, "/api/sessions", { token: auth.token })
    expect(list.status).toBe(200)
    expect(await list.json()).toEqual([
      expect.objectContaining({
        id: createdPayload.session_id,
        intent: "build server layer",
        status: "created",
      }),
    ])

    const detail = await apiFetch(baseUrl, `/api/sessions/${createdPayload.session_id}`, {
      token: auth.token,
    })
    expect(detail.status).toBe(200)
    expect(await detail.json()).toEqual(
      expect.objectContaining({
        id: createdPayload.session_id,
        intent: "build server layer",
      }),
    )

    const sessionDir = join(workspace, "sessions", createdPayload.session_id)
    await mkdir(sessionDir, { recursive: true })
    await writeFile(join(sessionDir, "note.txt"), "hello from file route", "utf8")

    const file = await apiFetch(
      baseUrl,
      `/api/sessions/${createdPayload.session_id}/files/${encodeURIComponent("note.txt")}`,
      { token: auth.token },
    )
    expect(file.status).toBe(200)
    expect(await file.text()).toBe("hello from file route")

    const escapedFile = join(workspace, "escaped.txt")
    await writeFile(escapedFile, "escaped", "utf8")
    await symlink(escapedFile, join(sessionDir, "escape-link.txt"))

    const symlinkEscape = await apiFetch(
      baseUrl,
      `/api/sessions/${createdPayload.session_id}/files/${encodeURIComponent("escape-link.txt")}`,
      { token: auth.token },
    )
    expect(symlinkEscape.status).toBe(403)

    const traversal = await apiFetch(
      baseUrl,
      `/api/sessions/${createdPayload.session_id}/files/${encodeURIComponent("../escape.txt")}`,
      { token: auth.token },
    )
    expect(traversal.status).toBe(403)

    const deleted = await apiFetch(baseUrl, `/api/sessions/${createdPayload.session_id}`, {
      method: "DELETE",
      token: auth.token,
    })
    expect(deleted.status).toBe(200)
    expect(await deleted.json()).toEqual({ deleted: true })
  })
})

async function startServer(): Promise<{
  baseUrl: string
  close: () => Promise<void>
  workspace: string
}> {
  const workspace = await mkdtemp(join(tmpdir(), "pi-server-rest-"))
  const { server } = createApp({ workspace })

  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => resolvePromise())
  })

  const address = server.address()
  if (!address || typeof address === "string") {
    throw new Error("Server address unavailable")
  }

  return {
    workspace,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      await new Promise<void>((resolvePromise, reject) => {
        server.close((error) => (error ? reject(error) : resolvePromise()))
      })
      await rm(workspace, { recursive: true, force: true })
    },
  }
}

async function apiFetch(
  baseUrl: string,
  path: string,
  options: {
    method?: string
    body?: string
    token?: string
  } = {},
): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: options.method ?? "GET",
    headers: {
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    },
    body: options.body,
  })
}

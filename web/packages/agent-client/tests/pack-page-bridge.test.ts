import { describe, expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"
import { attachPackPageBridge } from "../src/pack-page-bridge"
import type { PackPermission } from "../src/resources/profile"

function fixture(fetchImpl?: typeof fetch, extra: Pick<Parameters<typeof attachPackPageBridge>[0], "sessions" | "openPage" | "sessionEvents" | "permissions" | "permissionCatalog"> = {}) {
  const client = new BladeClient({ baseUrl: "https://blade.example", token: "owner-token", fetchImpl: fetchImpl ?? vi.fn(async () => Response.json({ items: [] })) })
  const postMessage = vi.fn()
  const frame = { postMessage } as unknown as Window
  let receive: (event: MessageEvent) => Promise<void>
  const removeEventListener = vi.fn()
  const host = { addEventListener: (_: string, listener: typeof receive) => { receive = listener }, removeEventListener } as unknown as Window
  const openSession = vi.fn()
  const off = attachPackPageBridge({ client, frame, host, pack: "cases", collections: ["cases"], openSession, ...extra })
  const request = (method: string, params: unknown, source = frame) => receive({ source, data: { type: "blade:pack:request", id: "1", method, params } } as MessageEvent)
  return { client, postMessage, frame, off, request, removeEventListener, openSession }
}

describe("pack page bridge", () => {
  it("binds reads to the parent-selected pack and bearer identity, ignoring page claims", async () => {
    const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer owner-token")
      expect(new URL(String(url)).pathname).toBe("/api/packs/cases/records/cases")
      return Response.json({ items: [{ id: "1234" }] })
    })
    const f = fixture(fetcher)
    await f.request("records.list", { collection: "cases", pack: "foreign", user_id: "other" })
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(f.postMessage).toHaveBeenLastCalledWith({ type: "blade:pack:response", id: "1", result: { items: [{ id: "1234" }] } }, "*")
    await f.request("records.list", { collection: "secret" })
    await f.request("records.upsert", { collection: "cases", data: {} })
    await f.request("records.list", { collection: "cases" }, {} as Window)
    expect(fetcher).toHaveBeenCalledTimes(1)
    f.off()
    await f.request("records.list", { collection: "cases" })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it("filters invalidations, refreshes on reconnect/replacement, and revokes subscriptions", async () => {
    const f = fixture()
    await f.request("records.subscribe", { collection: "cases" })
    const socket = f.client.socket()
    const changed = socket.listeners("pack:records_changed")[0]
    const count = f.postMessage.mock.calls.length
    changed({ pack: "other", collection: "cases" })
    changed({ pack: "cases", collection: "other" })
    expect(f.postMessage).toHaveBeenCalledTimes(count)
    changed({ pack: "cases", collection: "cases" })
    for (const listener of socket.listeners("connect")) listener()
    expect(f.postMessage).toHaveBeenCalledTimes(count + 2)
    f.client.setBaseUrl("https://next.example")
    expect(socket.listeners("pack:records_changed")).toHaveLength(0)
    expect(f.client.socket().listeners("pack:records_changed")).toHaveLength(1)
    await f.request("records.unsubscribe", { collection: "cases" })
    expect(f.client.socket().listeners("pack:records_changed")).toHaveLength(0)
    await f.request("records.subscribe", { collection: "cases" })
    f.off()
    expect(f.client.socket().listeners("pack:records_changed")).toHaveLength(0)
    expect(f.removeEventListener).toHaveBeenCalledOnce()
  })

  it("opens only the resolved owned route and suppresses late results after disposal", async () => {
    let resolve!: (response: Response) => void
    const fetcher = vi.fn((_url: RequestInfo | URL, _init?: RequestInit) => new Promise<Response>((done) => { resolve = done }))
    const f = fixture(fetcher)
    const pending = f.request("session.openByTag", { tag: "case:1234", pack: "other" })
    expect(String(fetcher.mock.calls[0]?.[0])).toContain("/api/packs/cases/sessions/by-tag?tag=case%3A1234")
    resolve(Response.json({ session_id: "s1" }))
    await pending
    expect(f.openSession).toHaveBeenCalledWith("s1")
    const late = f.request("session.openByTag", { tag: "case:1234" })
    f.off()
    resolve(Response.json({ session_id: "late" }))
    await late
    expect(f.openSession).toHaveBeenCalledTimes(1)
  })
})

it("binds event, key and simulated deletion actions to the host account and pack", async () => {
  const fetcher = vi.fn(async () => Response.json({ id: "event1", status: "pending" }))
  const f = fixture(fetcher)
  await f.request("events.emit", { pack: "foreign", user_id: "victim", type: "mail", payload: { text: "传票" }, dedupe_key: "one" })
  const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit]
  expect(String(url)).toBe("https://blade.example/api/packs/cases/events")
  expect(new Headers(init.headers).get("Authorization")).toBe("Bearer owner-token")
  expect(JSON.parse(String(init.body))).toEqual({ type: "mail", payload: { text: "传票" }, dedupe_key: "one" })
  await f.request("events.get", { id: "event1", pack: "foreign" })
  await f.request("hook.rotate", { pack: "foreign" })
  await f.request("records.clearSimulated", { collection: "cases", user_id: "victim" })
  expect(String((fetcher.mock.calls[1] as unknown as [string])[0])).toContain("/api/packs/cases/events/event1")
  expect(String((fetcher.mock.calls[2] as unknown as [string])[0])).toContain("/api/packs/cases/hook-key")
  expect(String((fetcher.mock.calls[3] as unknown as [string])[0])).toContain("/api/packs/cases/simulated-records/cases")
  await f.request("records.clearSimulated", { collection: "foreign" })
  await f.request("events.emit", { type: "mail", dedupe_key: "one" })
  expect(fetcher).toHaveBeenCalledTimes(4)
  f.off()
  await f.request("events.emit", { type: "mail", payload: {}, dedupe_key: "late" })
  expect(fetcher).toHaveBeenCalledTimes(4)
})

it("creates and submits through the host while scoping status, send and open to the current pack", async () => {
  const status = { state: "waiting_input", title: "案件", last_reply: { text: "请补充材料", at: "2026-11-23T00:00:00Z" } }
  const fetcher = vi.fn(async (url: RequestInfo | URL) => {
    const path = new URL(String(url)).pathname
    expect(path).toMatch(/^\/api\/packs\/cases\/sessions\//)
    if (!path.includes("/owned/")) return Response.json({ detail: "对话不存在" }, { status: 404 })
    return Response.json(path.endsWith("/status") ? status : { session_id: "owned" })
  })
  const create = vi.fn(async () => ({ session_id: "owned" }))
  const send = vi.fn(async () => true)
  const openPage = vi.fn((target) => target === "nav.factory")
  const f = fixture(fetcher, { sessions: { create, send }, openPage })
  await f.request("session.create", { tag: "case:1234", title: "案件", message: "请梳理", pack: "foreign" })
  expect(create).toHaveBeenCalledWith({ tag: "case:1234", title: "案件" }, expect.any(AbortSignal))
  expect(send).toHaveBeenLastCalledWith("owned", "请梳理", expect.any(AbortSignal))
  await f.request("session.status", { session_id: "owned" })
  expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ result: status }), "*")
  await f.request("session.send", { session_id: "owned", message: "继续" })
  expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ result: { accepted: true } }), "*")
  expect(send).toHaveBeenLastCalledWith("owned", "继续", expect.any(AbortSignal))
  await f.request("session.open", { session_id: "owned" })
  expect(f.openSession).toHaveBeenCalledWith("owned")
  for (const method of ["session.send", "session.status", "session.open"]) {
    await f.request(method, { session_id: "foreign", message: "不能发送" })
    expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ error: "对话不存在" }), "*")
  }
  expect(send).toHaveBeenCalledTimes(2)
  expect(f.openSession).toHaveBeenCalledOnce()
  await f.request("nav.open", { target: "nav.factory" })
  expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ result: { opened: true } }), "*")
  await f.request("nav.open", { target: "other.board" })
  expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ error: "此页面无法打开" }), "*")
  f.off()
})

it("cancels a frame's pending create before any first message is submitted", async () => {
  let finish!: (value: { session_id: string }) => void
  const create = vi.fn((_input, _signal) => new Promise<{ session_id: string }>((resolve) => { finish = resolve }))
  const send = vi.fn(async () => true)
  const f = fixture(undefined, { sessions: { create, send } })
  const pending = f.request("session.create", { tag: "tag", message: "不要发送" })
  const signal = create.mock.calls[0]?.[1] as AbortSignal
  f.off()
  finish({ session_id: "owned" })
  await pending
  expect(signal.aborted).toBe(true)
  expect(send).not.toHaveBeenCalled()
  expect(f.postMessage).toHaveBeenCalledOnce()
})

it("passes a caller's retry key through send and through untagged create across frame reloads", async () => {
  const create = vi.fn(async () => ({ session_id: "owned" }))
  const send = vi.fn(async () => true)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const f = fixture(async () => Response.json({ session_id: "owned" }), { sessions: { create, send } })
    await f.request("session.create", { message: "第一条", request_id: "create-key" })
    await f.request("session.send", { session_id: "owned", message: "第二条", request_id: "send-key" })
    f.off()
  }
  expect(create.mock.calls).toEqual([
    [{ request_id: "create-key" }, expect.any(AbortSignal)],
    [{ request_id: "create-key" }, expect.any(AbortSignal)],
  ])
  expect(send.mock.calls).toEqual([
    ["owned", "第一条", expect.any(AbortSignal), "create-key"],
    ["owned", "第二条", expect.any(AbortSignal), "send-key"],
    ["owned", "第一条", expect.any(AbortSignal), "create-key"],
    ["owned", "第二条", expect.any(AbortSignal), "send-key"],
  ])
})

const catalog: PackPermission[] = [
  { name: "sessions.read", label: "对话", routes: [{ method: "GET", pattern: "/api/sessions", query: ["limit", "offset", "chat_group_id"], response: { items: { id: null, intent: null, pack: null, updated_at: null }, total: null, limit: null, offset: null } }] },
  { name: "me.read", label: "成员", routes: [{ method: "GET", pattern: "/api/auth/me", response: { display_name: null, avatar_url: null } }] },
  { name: "llm", label: "模型", routes: [{ method: "POST", pattern: "/api/llm/chat/completions", response: { choices: { message: { content: null } } } }] },
  { name: "market.read", label: "技能", routes: [{ method: "GET", pattern: "/api/skills/installed", response: { id: null, install_count: null } }] },
  { name: "records.write", label: "记录", routes: [] },
]

it("denies undeclared routes and invalid paths, and exposes only the member projection", async () => {
  const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(new URL(String(url)).search).toBe("?miniapp=1")
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer owner-token")
    return Response.json({ display_name: "成员", avatar_url: null, token: "owner-token" })
  })
  const f = fixture(fetcher, { permissions: [catalog[1]], permissionCatalog: catalog })
  await f.request("api.request", { method: "GET", path: "/api/sessions" })
  expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ error: expect.stringContaining("sessions.read") }), "*")
  for (const path of ["https://blade.example/api/auth/me", "/api//auth/me", "/api/auth/me?x=1", "/api/auth/me#x",
    "/api/../auth/me", "/api/auth\\me", "/api/auth%2Fme", "/api/auth%5cme", "/api/auth/me\u0001", "/api/auth/me "]) {
    await f.request("api.request", { method: "GET", path })
    expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ error: "接口路径无效" }), "*")
  }
  await f.request("api.request", { method: "POST", path: "/api/auth/me" })
  expect(fetcher).not.toHaveBeenCalled()
  await f.request("api.request", { method: "GET", path: "/api/auth/me", query: { token: "payload" } })
  expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ error: expect.stringContaining("token") }), "*")
  expect(fetcher).not.toHaveBeenCalled()
  await f.request("api.request", { method: "GET", path: "/api/auth/me" })
  expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    result: { status: 200, data: { display_name: "成员", avatar_url: null } },
  }), "*")
  f.off()
})

it("rejects session content search before making a network request", async () => {
  const fetcher = vi.fn(async () => Response.json({ items: [] }))
  const f = fixture(fetcher, { permissions: catalog })
  const request = { method: "GET", path: "/api/sessions" }
  await f.request("api.request", { ...request, query: { q: "会议" } })
  expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ error: expect.stringContaining("q") }), "*")
  expect(fetcher).not.toHaveBeenCalled()
  await f.request("api.request", { ...request, query: { limit: 10, offset: 0 } })
  expect(fetcher).toHaveBeenCalledOnce()
  f.off()
})

it("projects a plain session list without history fields or newly added fields", async () => {
  const item = { id: "session", intent: "标题", pack: "cases", updated_at: "2026-11-25" }
  const f = fixture(async () => Response.json({
    items: [{ ...item, plan_summary: "计划正文", future: "新增字段" }],
    total: 1, limit: 20, offset: 0, future: "新增字段",
  }), { permissions: catalog })
  await f.request("api.request", { method: "GET", path: "/api/sessions" })
  expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    result: { status: 200, data: { items: [item], total: 1, limit: 20, offset: 0 } },
  }), "*")
  f.off()
})

it("projects top-level skill arrays and nested model choices on success", async () => {
  const f = fixture(async (url) => Response.json(String(url).includes("/skills/installed")
    ? [{ id: "skill", install_count: 12, new_field: true }]
    : { choices: [{ message: { content: "hello", new_field: true }, new_field: true }], new_field: true }),
  { permissions: catalog })
  await f.request("api.request", { method: "GET", path: "/api/skills/installed" })
  expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    result: { status: 200, data: [{ id: "skill", install_count: 12 }] },
  }), "*")
  await f.request("llm.complete", { messages: [{ role: "user", content: "hello" }] })
  expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    result: { choices: [{ message: { content: "hello" } }] },
  }), "*")
  f.off()
})

it.each([401, 403, 404])("returns HTTP %i with backend detail without refreshing or retrying", async (status) => {
  const fetcher = vi.fn(async () => Response.json({ detail: "说明" }, { status }))
  const f = fixture(fetcher, { permissions: catalog })
  const refresh = vi.spyOn(f.client, "tryRefresh" as never)
  await f.request("api.request", { method: "GET", path: "/api/sessions" })
  expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ result: { status, data: { detail: "说明" } } }), "*")
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(refresh).not.toHaveBeenCalled()
  f.off()
})

it("coalesces and caches ordered GET queries for five seconds within the page budget", async () => {
  vi.useFakeTimers()
  try {
    const fetcher = vi.fn(async (url: RequestInfo | URL) => {
      expect(new URL(String(url)).search).toBe("?chat_group_id=a%26b&limit=10")
      return Response.json({ items: [] })
    })
    const f = fixture(fetcher, { permissions: catalog })
    const get = (query: object) => f.request("api.request", { method: "GET", path: "/api/sessions", query })
    await Promise.all([get({ limit: 10, chat_group_id: "a&b" }), get({ chat_group_id: "a&b", limit: 10 })])
    for (let i = 0; i < 18; i++) await get({ limit: 10, chat_group_id: "a&b" })
    await get({ limit: 10, chat_group_id: "a&b" })
    expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ result: { status: 200, data: { items: [] } } }), "*")
    expect(fetcher).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(5000)
    await get({ limit: 10, chat_group_id: "a&b" })
    expect(fetcher).toHaveBeenCalledTimes(2)
    f.off()
  } finally {
    vi.useRealTimers()
  }
})

it("shares the model budget across both methods and forces non-streaming", async () => {
  let resolve!: (response: Response) => void
  const fetcher = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
    expect(JSON.parse(String(init?.body))).toEqual({ messages: [{ role: "user", content: "hi" }], stream: false })
    return new Promise<Response>((done) => { resolve = done })
  })
  const f = fixture(fetcher, { permissions: catalog })
  const body = { messages: [{ role: "user", content: "hi" }], stream: true }
  for (let i = 0; i < 10; i++) {
    const pending = f.request("llm.complete", body)
    await f.request("api.request", { method: "POST", path: "/api/llm/chat/completions", body })
    expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ error: "调用太频繁，请稍后再试" }), "*")
    resolve(Response.json({ detail: "当前没有可用模型" }, { status: 422 }))
    await pending
    expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ error: "当前没有可用模型" }), "*")
  }
  await f.request("llm.complete", body)
  expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ error: "调用太频繁，请稍后再试" }), "*")
  expect(fetcher).toHaveBeenCalledTimes(10)
  f.off()
})

it("limits response bytes and aborts pending work on disposal", async () => {
  const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(_url)).search) {
      return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)))
    }
    return Response.json("x".repeat(2 * 1024 * 1024))
  })
  const f = fixture(fetcher, { permissions: catalog })
  await f.request("api.request", { method: "GET", path: "/api/sessions" })
  expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ error: "返回内容过大" }), "*")
  const pending = f.request("api.request", { method: "GET", path: "/api/sessions", query: { limit: 1 } })
  const count = f.postMessage.mock.calls.length
  f.off()
  await pending
  expect(fetcher.mock.calls[1][1]?.signal?.aborted).toBe(true)
  expect(f.postMessage).toHaveBeenCalledTimes(count)
})

it("writes only the declared collection and updates both subscribed frames", async () => {
  const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    return Response.json(init?.method === "DELETE" ? { deleted: true } : { id: "one" })
  })
  const a = fixture(fetcher, { permissions: catalog })
  const b = fixture(fetcher, { permissions: catalog })
  for (const frame of [a, b]) await frame.request("records.subscribe", { collection: "cases" })
  await a.request("records.upsert", { collection: "other", data: {} })
  expect(fetcher).not.toHaveBeenCalled()
  await a.request("records.upsert", { collection: "cases", data: { title: "hello" }, user_id: "other" })
  await a.request("records.upsert", { collection: "cases", id: "one", data: { title: "update" } })
  await a.request("records.delete", { collection: "cases", id: "one" })
  expect(fetcher.mock.calls.map(([url, init]) => [new URL(String(url)).pathname, init?.method, init?.body])).toEqual([
    ["/api/packs/cases/records/cases", "POST", JSON.stringify({ data: { title: "hello" } })],
    ["/api/packs/cases/records/cases/one", "PUT", JSON.stringify({ data: { title: "update" } })],
    ["/api/packs/cases/records/cases/one", "DELETE", undefined],
  ])
  for (const frame of [a, b]) {
    frame.client.socket().listeners("pack:records_changed")[0]({ collection: "cases", pack: "cases" })
    expect(frame.postMessage).toHaveBeenLastCalledWith({ type: "blade:pack:records_changed", collection: "cases" }, "*")
    frame.off()
  }
})

it("notifies only for accepted submissions in this page and removes watches on disposal", async () => {
  const callbacks = new Map<string, (status: "completed" | "failed" | "stopped") => void>()
  const unsubscribe = vi.fn()
  const f = fixture(async (url) => String(url).includes("/foreign/")
    ? Response.json({ detail: "对话不存在" }, { status: 404 })
    : Response.json({ state: "idle" }), {
    sessions: { create: async () => ({ session_id: "created" }), send: async (_sid, message) => message !== "rejected" },
    sessionEvents: { subscribe(sid, listener) { callbacks.set(sid, listener); return unsubscribe } },
  })
  await f.request("session.status", { session_id: "foreign" })
  expect(callbacks.size).toBe(0)
  await f.request("session.create", {})
  await f.request("session.status", { session_id: "owned" })
  await f.request("session.open", { session_id: "owned" })
  expect(callbacks.size).toBe(0)
  await f.request("session.send", { session_id: "owned", message: "rejected" })
  const afterRejection = f.postMessage.mock.calls.length
  callbacks.get("owned")?.("completed")
  expect(f.postMessage).toHaveBeenCalledTimes(afterRejection)
  await f.request("session.send", { session_id: "owned", message: "accepted" })
  await f.request("session.create", { message: "accepted" })
  expect([...callbacks.keys()]).toEqual(["owned", "created"])
  callbacks.get("created")?.("completed")
  expect(f.postMessage).toHaveBeenLastCalledWith({
    type: "blade:pack:session_finished", session_id: "created", status: "completed",
  }, "*")
  for (const status of ["completed", "failed", "stopped"] as const) {
    callbacks.get("owned")?.(status)
    expect(f.postMessage).toHaveBeenLastCalledWith({ type: "blade:pack:session_finished", session_id: "owned", status }, "*")
  }
  f.off()
  expect(unsubscribe).toHaveBeenCalledTimes(2)
  const count = f.postMessage.mock.calls.length
  callbacks.get("created")?.("completed")
  expect(f.postMessage).toHaveBeenCalledTimes(count)
})

it.each(["headers", "body"])("bounds distinct GETs stalled in %s and retries the expired entry", async phase => {
  vi.useFakeTimers()
  let stall = true
  const cancelled = vi.fn()
  const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    if (!stall) return Response.json({ items: [] })
    if (phase === "headers") return new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => {
        cancelled()
        reject(init!.signal!.reason)
      }, { once: true })
    })
    return new Response(new ReadableStream({ cancel: cancelled }))
  })
  const f = fixture(fetcher, { permissions: catalog })
  try {
    const get = (offset: number) => f.request("api.request", { method: "GET", path: "/api/sessions", query: { offset } })
    const pending = Array.from({ length: 20 }, (_, offset) => get(offset))
    const joined = get(0)
    await vi.advanceTimersByTimeAsync(1000) // The token bucket has refilled, while all slots are occupied.
    await get(20)
    expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ error: "调用太频繁，请稍后再试" }), "*")
    expect(fetcher).toHaveBeenCalledTimes(20)
    await vi.advanceTimersByTimeAsync(9000)
    await Promise.all([...pending, joined])
    expect(cancelled).toHaveBeenCalledTimes(20)
    expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ error: "暂时无法连接服务，请稍后再试" }), "*")
    stall = false
    await get(0)
    expect(fetcher).toHaveBeenCalledTimes(21)
    expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ result: { status: 200, data: { items: [] } } }), "*")
  } finally {
    f.off()
    vi.useRealTimers()
  }
})

it("cancels a GET body reader when the page is disposed without responding to the old frame", async () => {
  let pulled!: () => void
  const reading = new Promise<void>(resolve => { pulled = resolve })
  const cancel = vi.fn()
  const f = fixture(async () => new Response(new ReadableStream({ pull: pulled, cancel })), { permissions: catalog })
  const pending = f.request("api.request", { method: "GET", path: "/api/sessions" })
  await reading
  const count = f.postMessage.mock.calls.length
  f.off()
  await pending
  expect(cancel).toHaveBeenCalledOnce()
  expect(f.postMessage).toHaveBeenCalledTimes(count)
})

it("proxies external HTTP through the selected pack with member auth and revokes it on disposal", async () => {
  const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(String(url)).toBe("https://blade.example/api/packs/cases/http")
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer owner-token")
    expect(init?.signal).toBeInstanceOf(AbortSignal)
    return Response.json({ status: 200, headers: { "content-type": "application/json" }, data: { items: [] } })
  })
  const f = fixture(fetcher, { permissions: [{ name: "http", label: "外部请求", routes: [] }] })
  await f.request("http.fetch", { method: "GET", url: "https://search.intra/api/search", query: { q: "合同" } })
  expect(fetcher).toHaveBeenCalledOnce()
  expect(f.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ result: expect.objectContaining({ status: 200 }) }), "*")
  f.off()
  expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true)
  const denied = fixture(fetcher)
  await denied.request("http.fetch", { method: "GET", url: "https://search.intra" })
  expect(fetcher).toHaveBeenCalledOnce()
  expect(denied.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ error: expect.stringContaining("http") }), "*")
})

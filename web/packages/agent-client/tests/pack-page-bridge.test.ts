import { describe, expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"
import { attachPackPageBridge } from "../src/pack-page-bridge"

function fixture(fetchImpl?: typeof fetch, extra: Pick<Parameters<typeof attachPackPageBridge>[0], "sessions" | "openPage"> = {}) {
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
    socket.listeners("connect")[0]()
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

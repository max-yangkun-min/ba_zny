import { describe, expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"

describe("account pack profile", () => {
  it("uses the authenticated client for profile, lifecycle, and package files", async () => {
    const calls: { path: string; init?: RequestInit }[] = []
    const client = new BladeClient({ baseUrl: "https://blade.example", token: "alice-token", fetchImpl: async (url, init) => {
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer alice-token")
      calls.push({ path: new URL(String(url)).pathname, init })
      return String(url).includes("/files/") ? new Response("<h1>案件台</h1>") : Response.json({ version: "123", items: [] })
    } })
    await client.profile.get()
    await client.styles.list()
    await client.styles.select("full")
    await client.styles.reset()
    expect(await client.styles.file("clean", "preview.png")).toBe("<h1>案件台</h1>")
    await client.packs.list()
    await client.packs.reset()
    await client.packs.applyLayout([{ op: "hide", target: "right.browser" }])
    expect(await client.packs.file("cases", "ui/board.html")).toBe("<h1>案件台</h1>")
    expect(calls.map((c) => [c.init?.method, c.path])).toEqual([
      ["GET", "/api/profile"], ["GET", "/api/styles"], ["POST", "/api/styles/full/select"],
      ["POST", "/api/styles/reset"], ["GET", "/api/styles/clean/files/preview.png"], ["GET", "/api/packs"],
      ["POST", "/api/packs/reset"], ["POST", "/api/packs/layout"], ["GET", "/api/packs/cases/files/ui/board.html"],
    ])
  })
  it("refreshes on changes/reconnect, rebinds a replaced socket, and cleans up", () => {
    const client = new BladeClient({ baseUrl: "https://blade.example", token: "test" })
    const old = client.socket()
    const initialConnectListeners = old.listeners("connect").length
    const refresh = vi.fn()
    const off = client.profile.onChanged(refresh)
    old.listeners("profile:changed")[0]({ version: "first" })
    for (const listener of old.listeners("connect")) listener()
    expect(refresh).toHaveBeenCalledTimes(2)
    client.setBaseUrl("https://other.example")
    const next = client.socket()
    expect(refresh).toHaveBeenCalledTimes(3)
    expect(old.listeners("profile:changed")).toHaveLength(0)
    next.listeners("profile:changed")[0]({ version: "second" })
    expect(refresh).toHaveBeenCalledTimes(4)
    off()
    expect(next.listeners("profile:changed")).toHaveLength(0)
    expect(next.listeners("connect")).toHaveLength(initialConnectListeners)
    for (const listener of next.listeners("connect")) listener()
    expect(refresh).toHaveBeenCalledTimes(4)
  })
})

it("sends raw import and skin JSON unchanged, including repeated keys", async () => {
  const raw = '{ "version": "1", "version": "2" }\n'
  const calls: Array<[string, unknown]> = []
  const client = new BladeClient({ baseUrl: "https://blade.example", token: "test", fetchImpl: async (url, init) => {
    const endpoint = new URL(String(url))
    expect(new Headers(init?.headers).get("content-type")).toBe("application/json")
    calls.push([endpoint.pathname + endpoint.search, init?.body])
    return Response.json({ ok: true })
  } })
  await client.admin.unit.previewImport(raw)
  await client.admin.unit.import(raw)
  await client.admin.styles.preview(raw)
  await client.admin.styles.upload(raw)
  expect(calls).toEqual([
    ["/api/admin/unit/import?dry_run=1", raw],
    ["/api/admin/unit/import", raw],
    ["/api/admin/styles?dry_run=1", raw],
    ["/api/admin/styles", raw],
  ])
})

it("sends the administrator's displayed origins when saving a miniapp secret", async () => {
  const fetcher = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    expect(JSON.parse(String(init?.body))).toEqual({ name: "token", value: "secret", origins: ["https://old.intra:443"] })
    return Response.json({ token: "filled" })
  })
  const client = new BladeClient({ baseUrl: "https://blade.example", token: "admin", fetchImpl: fetcher })
  await client.admin.miniapps.setSecret("search", "token", "secret", ["https://old.intra:443"])
  expect(fetcher).toHaveBeenCalledOnce()
})

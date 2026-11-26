import { expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"
import { PluginsResource } from "../src/resources/plugins"

it("sends file opener calls through the authenticated client with encoded session and abort signal", async () => {
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ response: {} }), { headers: { "Content-Type": "application/json" } }))
  const client = new BladeClient({ baseUrl: "https://blade.test", token: "file-opener-test", fetchImpl: fetcher })
  const signal = new AbortController().signal
  await client.sessions.openFileOpener("session/1", { plugin: "demo", opener: "edit", path: "文件.docx" }, { signal })
  await client.sessions.callFileOpener("session/1", { token: "instance", request_id: "request", name: "save", arguments: {}, file: "save", base_revision: "revision" }, { signal })
  expect(fetcher.mock.calls).toHaveLength(2)
  const [url, init] = fetcher.mock.calls[1] as unknown as [string, RequestInit]
  expect(url).toBe("https://blade.test/api/sessions/session%2F1/file-openers:call")
  expect(new Headers(init.headers).get("Authorization")).toBe("Bearer file-opener-test")
  expect(init.signal).toBe(signal)
  expect(JSON.parse(init.body as string)).toMatchObject({ file: "save", base_revision: "revision" })
})

it("observing the loaded directory makes no request and discards a previous identity's snapshot", async () => {
  const jsonFromInit = vi.fn(async () => ({ plugins: [{ name: "demo", file_openers: [] }] }))
  const client = { options: { baseUrl: "https://blade.test" }, token: "first", jsonFromInit }
  const resource = new PluginsResource(client as unknown as BladeClient)
  const changed = vi.fn()
  const off = resource.subscribeCatalog(changed)
  expect(resource.getCatalogSnapshot()).toBeUndefined()
  expect(jsonFromInit).not.toHaveBeenCalled()
  await resource.catalog()
  expect(resource.getCatalogSnapshot()?.[0]?.name).toBe("demo")
  expect(changed).toHaveBeenCalledOnce()
  client.token = "second"
  expect(resource.getCatalogSnapshot()).toBeUndefined()
  off()
})

it("loads a missing directory once on demand and shares requests with existing catalog consumers", async () => {
  let resolve!: (value: { plugins: [] }) => void
  const jsonFromInit = vi.fn(() => new Promise<{ plugins: [] }>((done) => { resolve = done }))
  const resource = new PluginsResource({ options: { baseUrl: "https://blade.test" }, token: "identity", jsonFromInit } as unknown as BladeClient)
  const existingConsumer = resource.catalog()
  const preview = resource.ensureCatalog()
  expect(jsonFromInit).toHaveBeenCalledOnce()
  resolve({ plugins: [] })
  await Promise.all([preview, existingConsumer])
  await resource.ensureCatalog()
  expect(jsonFromInit).toHaveBeenCalledOnce()
})

it("a failed directory request can be retried by the next preview", async () => {
  const jsonFromInit = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ plugins: [] })
  const resource = new PluginsResource({ options: { baseUrl: "https://blade.test" }, token: "identity", jsonFromInit } as unknown as BladeClient)
  await expect(resource.ensureCatalog()).rejects.toThrow("offline")
  expect(resource.getCatalogSnapshot()).toBeUndefined()
  await expect(resource.ensureCatalog()).resolves.toEqual({ plugins: [] })
})

it("invalidates snapshots and pending requests when a cookie client switches servers", async () => {
  const replies: Array<(value: Response) => void> = []
  const fetcher = vi.fn(() => new Promise<Response>((resolve) => replies.push(resolve)))
  const client = new BladeClient({ baseUrl: "https://first.test", token: () => null, tokenStorage: "memory", fetchImpl: fetcher })
  const reply = (name: string) => new Response(JSON.stringify({ plugins: [{ name }] }), { headers: { "Content-Type": "application/json" } })
  const first = client.plugins.catalog()
  client.setBaseUrl("https://second.test")
  const second = client.plugins.ensureCatalog()
  expect(fetcher).toHaveBeenCalledTimes(2)
  replies[1]!(reply("second"))
  await second
  expect(client.plugins.getCatalogSnapshot()?.[0]?.name).toBe("second")
  replies[0]!(reply("first"))
  await first
  expect(client.plugins.getCatalogSnapshot()?.[0]?.name).toBe("second")
  client.setBaseUrl("https://third.test")
  expect(client.plugins.getCatalogSnapshot()).toBeUndefined()
  const third = client.plugins.ensureCatalog()
  expect(fetcher).toHaveBeenCalledTimes(3)
  replies[2]!(reply("third"))
  await third
  expect(client.plugins.getCatalogSnapshot()?.[0]?.name).toBe("third")
})

it("distinguishes a partial directory from confirmed removals", async () => {
  const plugin = { name: "csv", installed: true, file_openers: [{ id: "table" }] }
  const jsonFromInit = vi.fn().mockResolvedValueOnce({ plugins: [plugin] })
    .mockResolvedValueOnce({ complete: false, plugins: [{ name: "official-doc-proofread" }] })
    .mockResolvedValueOnce({ complete: true, plugins: [] })
  const resource = new PluginsResource({ options: { baseUrl: "https://blade.test" }, token: "a", jsonFromInit } as unknown as BladeClient)
  await resource.catalog()
  await resource.catalog()
  expect(resource.isCatalogPartial()).toBe(true)
  expect(resource.getCatalogSnapshot()).not.toContainEqual(plugin)
  await resource.catalog()
  expect(resource.getCatalogSnapshot()).toEqual([])
  expect(resource.isCatalogPartial()).toBe(false)
})

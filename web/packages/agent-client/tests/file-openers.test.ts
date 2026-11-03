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
  const client = { token: "first", jsonFromInit }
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
  const resource = new PluginsResource({ token: "identity", jsonFromInit } as unknown as BladeClient)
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
  const resource = new PluginsResource({ token: "identity", jsonFromInit } as unknown as BladeClient)
  await expect(resource.ensureCatalog()).rejects.toThrow("offline")
  expect(resource.getCatalogSnapshot()).toBeUndefined()
  await expect(resource.ensureCatalog()).resolves.toEqual({ plugins: [] })
})

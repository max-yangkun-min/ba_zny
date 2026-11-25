import { createServer } from "node:http"
import { afterEach, expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"

afterEach(() => vi.unstubAllGlobals())

it.each(["auth", "models", "search", "origins"] as const)("%s 查询可通过 AbortSignal 终止等待", async resource => {
  let started!: () => void
  const reading = new Promise<void>(resolve => { started = resolve })
  vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    started()
    init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true })
  })))
  const client = new BladeClient({ baseUrl: "http://localhost:8020", tokenStorage: "memory" })
  const controller = new AbortController()
  const init = { signal: controller.signal }
  const requests = {
    auth: () => client.auth.getMe(init),
    models: () => client.models.list(init),
    search: () => client.sessions.searchOwnedContent({ q: "黄", limit: 50 }, init),
    origins: () => client.actionOrigins.execution("original-session", "original-run", controller.signal),
  }
  const request = requests[resource]()
  const rejected = expect(request).rejects.toMatchObject({ name: "AbortError" })
  await reading
  controller.abort()
  await rejected
})

// A real HTTP connection must close, rather than just rejecting a wrapper promise.
it("执行结果读取的 AbortSignal 终止真实 HTTP 请求", async () => {
  let received!: () => void
  let closed!: () => void
  const started = new Promise<void>(resolve => { received = resolve })
  const disconnected = new Promise<void>(resolve => { closed = resolve })
  const server = createServer((request, response) => {
    expect(request.url).toBe("/api/sessions/original-session/runs/original-run")
    response.on("close", closed)
    received()
  })
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("missing HTTP port")
  const client = new BladeClient({ baseUrl: `http://127.0.0.1:${address.port}`, tokenStorage: "memory" })
  const controller = new AbortController()
  try {
    const result = client.sessions.getRunResult("original-session", "original-run", { signal: controller.signal })
    const rejected = expect(result).rejects.toMatchObject({ name: "AbortError" })
    await started
    controller.abort()
    await rejected
    await disconnected
  } finally {
    controller.abort()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

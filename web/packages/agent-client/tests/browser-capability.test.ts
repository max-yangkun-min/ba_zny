import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { BladeClient } from "../src/blade-client"

import { describe, expect, it } from "vitest"
import { BrowserDisabledError, getBrowserCapability, isBrowserDisabledError } from "../src/browser-capability"
import { BladeApiError, decorateAuthError } from "../src/rest"

describe("managed browser capability", () => {
  it("reads capability without calling wake or health", async () => {
    const calls: string[] = []
    const policy = { enabled:false, source:"global", reason:"BROWSER_DISABLED", revision:"policy" }
    const client = { json: async <T,>(method:string,path:string):Promise<T> => { calls.push(`${method} ${path}`); return policy as T } }
    expect(await getBrowserCapability(client,"session/a")).toEqual(policy)
    expect(calls).toEqual(["GET /api/sessions/session%2Fa/browser/capability"])
  })
  it("treats a policy denial as terminal and keeps it distinct from login failure", () => {
    const error = new BrowserDisabledError("node_prohibited")
    expect(error.retryable).toBe(false)
    const apiError = new BladeApiError(new Response(null, { status:403 }), error.message)
    expect(decorateAuthError(apiError)).toBe(apiError)
    expect(apiError.message).toBe(error.message)
    expect(isBrowserDisabledError(error)).toBe(true)
    expect(isBrowserDisabledError(new Error("BROWSER_DISABLED: disabled"))).toBe(true)
    expect(isBrowserDisabledError(new Error("network failure"))).toBe(false)
  })
})

describe.each(["headers", "body"])("managed browser capability with slow %s", phase => {
  it("cancels the real HTTP response", async () => {
    let receive!: () => void
    let close!: () => void
    const received = new Promise<void>(resolve => { receive = resolve })
    const closed = new Promise<void>(resolve => { close = resolve })
    const server = createServer((_req, res) => {
      res.on("close", close)
      if (phase === "body") {
        res.writeHead(200, { "content-type": "application/json" })
        res.write('{"enabled":')
      }
      receive()
    })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    const { port } = server.address() as AddressInfo
    let headersReady!: () => void
    const headers = new Promise<void>(resolve => { headersReady = resolve })
    const client = new BladeClient({
      baseUrl: `http://127.0.0.1:${port}`,
      tokenStorage: "memory",
      fetchImpl: async (url, init) => {
        const response = await fetch(url, init)
        headersReady()
        return response
      },
    })
    try {
      const controller = new AbortController()
      const result = getBrowserCapability(client, "session", controller.signal)
      const cancelled = expect(result).rejects.toMatchObject({ name: "AbortError" })
      await (phase === "body" ? headers : received)
      controller.abort()
      await cancelled
      await closed
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })
})

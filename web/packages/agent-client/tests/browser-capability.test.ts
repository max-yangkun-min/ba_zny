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

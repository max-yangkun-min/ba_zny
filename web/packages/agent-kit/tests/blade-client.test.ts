import { afterEach, describe, expect, it, vi } from "vitest"
import { BladeClient } from "../src/client"

describe("BladeClient", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("sends cookie credentials without Authorization by default", async () => {
    const fetchSpy = mockFetch(jsonResponse({ ok: true }))
    const client = new BladeClient({ baseUrl: "http://x" })

    await client.json("GET", "/api/y")

    expect(fetchSpy).toHaveBeenCalledWith(
      "http://x/api/y",
      expect.objectContaining({
        credentials: "include",
        method: "GET",
      }),
    )
    expect(getRequestHeaders(fetchSpy).has("Authorization")).toBe(false)
  })

  it("keeps base URL path prefix for leading-slash REST paths", async () => {
    const fetchSpy = mockFetch(jsonResponse({ ok: true }))
    const client = new BladeClient({ baseUrl: "https://example.com/blade" })

    await client.json("GET", "/api/sessions")

    expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://example.com/blade/api/sessions")
  })

  it("keeps base URL path prefix when base URL has a trailing slash", async () => {
    const fetchSpy = mockFetch(jsonResponse({ ok: true }))
    const client = new BladeClient({ baseUrl: "https://example.com/blade/" })

    await client.json("GET", "/api/sessions")

    expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://example.com/blade/api/sessions")
  })

  it("keeps base URL path prefix for paths without a leading slash", async () => {
    const fetchSpy = mockFetch(jsonResponse({ ok: true }))
    const client = new BladeClient({ baseUrl: "https://example.com/blade" })

    await client.json("GET", "api/sessions")

    expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://example.com/blade/api/sessions")
  })

  it("adds Bearer Authorization while keeping cookie credentials", async () => {
    const fetchSpy = mockFetch(jsonResponse({ ok: true }))
    const client = new BladeClient({ baseUrl: "http://x", token: "sk-blade-abc" })

    await client.json("GET", "/api/y")

    expect(fetchSpy).toHaveBeenCalledWith(
      "http://x/api/y",
      expect.objectContaining({
        credentials: "include",
        method: "GET",
      }),
    )
    expect(getRequestHeaders(fetchSpy).get("Authorization")).toBe("Bearer sk-blade-abc")
  })

  it("reads text responses", async () => {
    mockFetch(new Response("hello"))
    const client = new BladeClient({ baseUrl: "http://x" })

    await expect(client.text("GET", "/api/y")).resolves.toBe("hello")
  })

  it("returns undefined for 204 JSON responses", async () => {
    mockFetch(new Response(null, { status: 204 }))
    const client = new BladeClient({ baseUrl: "http://x" })

    await expect(client.json("DELETE", "/api/y")).resolves.toBeUndefined()
  })

  it("reads blob responses", async () => {
    mockFetch(new Response("blob-data"))
    const client = new BladeClient({ baseUrl: "http://x" })

    const blob = await client.blob("GET", "/api/blob")

    expect(await blob.text()).toBe("blob-data")
  })

  it("sends FormData without forcing content-type", async () => {
    const fetchSpy = mockFetch(new Response(null, { status: 204 }))
    const form = new FormData()
    form.set("file", new Blob(["x"]), "x.txt")
    const client = new BladeClient({ baseUrl: "http://x" })

    const response = await client.formData("POST", "/api/upload", form)

    expect(response.status).toBe(204)
    const init = fetchSpy.mock.calls[0]?.[1] as RequestInit
    expect(init.body).toBe(form)
    expect(getRequestHeaders(fetchSpy).has("content-type")).toBe(false)
  })

  it("can return non-OK FormData responses when requested", async () => {
    mockFetch(jsonResponse({ uploaded: [], failed: [] }, { status: 413 }))
    const form = new FormData()
    const client = new BladeClient({ baseUrl: "http://x" })

    const response = await client.formData("POST", "/api/upload", form, { expectOk: false })

    expect(response.status).toBe(413)
    await expect(response.json()).resolves.toEqual({ uploaded: [], failed: [] })
  })

  it("keeps apiFetch-compatible JSON content-type for init bodies", async () => {
    const fetchSpy = mockFetch(jsonResponse({ ok: true }))
    const client = new BladeClient({ baseUrl: "http://x" })

    await client.jsonFromInit("api/y", {
      method: "POST",
      body: JSON.stringify({ name: "demo" }),
    })

    expect(getRequestHeaders(fetchSpy).get("content-type")).toBe("application/json")
  })

  it("builds authed URLs with token only when token exists", () => {
    const cookieClient = new BladeClient({ baseUrl: "http://x" })
    const tokenClient = new BladeClient({ baseUrl: "http://x", token: "sk-blade-abc" })

    expect(cookieClient.buildAuthedUrl("/api/y?download=1")).toBe("http://x/api/y?download=1")
    expect(tokenClient.buildAuthedUrl("/api/y?download=1")).toBe(
      "http://x/api/y?download=1&token=sk-blade-abc",
    )
  })

  it("builds authed URLs under the base URL path prefix", () => {
    const client = new BladeClient({
      baseUrl: "https://example.com/blade",
      token: "sk-blade-abc",
    })

    expect(client.buildAuthedUrl("/api/y?download=1")).toBe(
      "https://example.com/blade/api/y?download=1&token=sk-blade-abc",
    )
  })

  it("resolves token functions for each request", async () => {
    const fetchSpy = vi
      .spyOn(global, "fetch")
      .mockImplementation(() => Promise.resolve(jsonResponse({ ok: true })))
    let token = ""
    const client = new BladeClient({ baseUrl: "http://x", token: () => token })

    await client.json("GET", "/api/y")
    token = "sk-next"
    await client.json("GET", "/api/y")

    expect(new Headers(fetchSpy.mock.calls[0]?.[1]?.headers).has("Authorization")).toBe(false)
    expect(new Headers(fetchSpy.mock.calls[1]?.[1]?.headers).get("Authorization")).toBe(
      "Bearer sk-next",
    )
  })

  it("does not send Blade Authorization to external absolute URLs", async () => {
    const fetchSpy = mockFetch(jsonResponse({ ok: true }))
    const client = new BladeClient({ baseUrl: "http://blade.local", token: "sk-blade-abc" })

    await client.json("GET", "https://cdn.example.com/file.json")

    expect(fetchSpy).toHaveBeenCalledWith(
      "https://cdn.example.com/file.json",
      expect.objectContaining({ method: "GET" }),
    )
    expect(getRequestHeaders(fetchSpy).has("Authorization")).toBe(false)
  })

  it("does not send Blade Authorization to same-origin URLs outside the base path", async () => {
    const fetchSpy = mockFetch(jsonResponse({ ok: true }))
    const client = new BladeClient({
      baseUrl: "https://example.com/blade",
      token: "sk-blade-abc",
    })

    await client.jsonFromInit("https://example.com/other-service/x", {})

    expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://example.com/other-service/x")
    expect(getRequestHeaders(fetchSpy).has("Authorization")).toBe(false)
  })

  it("sends Blade Authorization to relative URLs under the base path", async () => {
    const fetchSpy = mockFetch(jsonResponse({ ok: true }))
    const client = new BladeClient({
      baseUrl: "https://example.com/blade",
      token: "sk-blade-abc",
    })

    await client.json("GET", "/api/sessions")

    expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://example.com/blade/api/sessions")
    expect(getRequestHeaders(fetchSpy).get("Authorization")).toBe("Bearer sk-blade-abc")
  })

  it("keeps sending Blade Authorization to same-origin URLs when base URL has no path prefix", async () => {
    const fetchSpy = mockFetch(jsonResponse({ ok: true }))
    const client = new BladeClient({
      baseUrl: "https://example.com",
      token: "sk-blade-abc",
    })

    await client.jsonFromInit("https://example.com/other-service/x", {})

    expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://example.com/other-service/x")
    expect(getRequestHeaders(fetchSpy).get("Authorization")).toBe("Bearer sk-blade-abc")
  })

  it("refreshes and retries once after a cookie-authenticated 401", async () => {
    const fetchSpy = vi
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(new Response("expired", { status: 401, statusText: "Unauthorized" }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
    const client = new BladeClient({ baseUrl: "http://x" })

    await expect(client.json("GET", "/api/y")).resolves.toEqual({ ok: true })

    expect(fetchSpy).toHaveBeenCalledTimes(3)
    expect(fetchSpy.mock.calls[0]?.[0]).toBe("http://x/api/y")
    expect(fetchSpy.mock.calls[1]?.[0]).toBe("http://x/api/auth/refresh")
    expect(fetchSpy.mock.calls[1]?.[1]).toEqual(
      expect.objectContaining({
        credentials: "include",
        method: "POST",
      }),
    )
    expect(fetchSpy.mock.calls[2]?.[0]).toBe("http://x/api/y")
    expect(fetchSpy.mock.calls[2]?.[1]).toEqual(
      expect.objectContaining({
        credentials: "include",
        method: "GET",
      }),
    )
  })

  it("does not refresh explicit Bearer token requests after a 401", async () => {
    const fetchSpy = vi
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(new Response("expired", { status: 401, statusText: "Unauthorized" }))
    const client = new BladeClient({ baseUrl: "http://x", token: "sk-blade-abc" })

    await expect(client.json("GET", "/api/y")).rejects.toMatchObject({ status: 401 })

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0]?.[0]).toBe("http://x/api/y")
  })

  it("does not refresh explicit token function requests after a 401", async () => {
    const fetchSpy = vi
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(new Response("expired", { status: 401, statusText: "Unauthorized" }))
    const client = new BladeClient({ baseUrl: "http://x", token: () => "fake" })

    await expect(client.json("GET", "/api/y")).rejects.toMatchObject({ status: 401 })

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0]?.[0]).toBe("http://x/api/y")
    expect(new Headers(fetchSpy.mock.calls[0]?.[1]?.headers).get("Authorization")).toBe(
      "Bearer fake",
    )
    expect(fetchSpy.mock.calls.some(([url]) => url === "http://x/api/auth/refresh")).toBe(false)
  })

  it("refreshes store-resolved REST token requests after a 401", async () => {
    const fetchSpy = vi
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(new Response("expired", { status: 401, statusText: "Unauthorized" }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
    const client = new BladeClient({ baseUrl: "http://x" })
    client._attachStoreRestTokenResolver(() => "store-token")

    await expect(client.json("GET", "/api/y")).resolves.toEqual({ ok: true })

    expect(fetchSpy).toHaveBeenCalledTimes(3)
    expect(fetchSpy.mock.calls[1]?.[0]).toBe("http://x/api/auth/refresh")
    expect(new Headers(fetchSpy.mock.calls[0]?.[1]?.headers).get("Authorization")).toBe(
      "Bearer store-token",
    )
    expect(new Headers(fetchSpy.mock.calls[2]?.[1]?.headers).get("Authorization")).toBe(
      "Bearer store-token",
    )
  })
})

function mockFetch(response: Response) {
  return vi.spyOn(global, "fetch").mockResolvedValue(response)
}

function jsonResponse(body: unknown, init: ResponseInit = {}) {
  const headers = new Headers(init.headers)
  headers.set("content-type", "application/json")
  return new Response(JSON.stringify(body), {
    ...init,
    headers,
  })
}

function getRequestHeaders(fetchSpy: ReturnType<typeof mockFetch>): Headers {
  const init = fetchSpy.mock.calls[0]?.[1] as RequestInit
  return new Headers(init.headers)
}

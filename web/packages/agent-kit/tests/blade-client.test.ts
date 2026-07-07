import { afterEach, describe, expect, it, vi } from "vitest"
import { BladeClient } from "../src/client"
import { AgentSocket } from "../src/react/sockets/event-bridge"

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

  it("creates temporary sessions by default", async () => {
    const fetchSpy = mockFetch(jsonResponse({ session_id: "sess-1" }))
    const client = new BladeClient({ baseUrl: "http://x" })

    await client.sessions.createSession()

    expect(fetchSpy.mock.calls[0]?.[0]).toBe("http://x/api/sessions")
    expect(getRequestJson(fetchSpy)).toMatchObject({
      intent: "",
      is_persistent: false,
    })
  })

  it("keeps explicit temporary session creation", async () => {
    const fetchSpy = mockFetch(jsonResponse({ session_id: "sess-1" }))
    const client = new BladeClient({ baseUrl: "http://x" })

    await client.sessions.createSessionWithRequest({
      intent: "临时分析",
      is_persistent: false,
    })

    expect(getRequestJson(fetchSpy)).toMatchObject({
      intent: "临时分析",
      is_persistent: false,
    })
  })

  it("keeps explicit persistent session creation", async () => {
    const fetchSpy = mockFetch(jsonResponse({ session_id: "sess-1" }))
    const client = new BladeClient({ baseUrl: "http://x" })

    await client.sessions.createSessionWithRequest({
      intent: "普通对话",
      is_persistent: true,
    })

    expect(getRequestJson(fetchSpy)).toMatchObject({
      intent: "普通对话",
      is_persistent: true,
    })
  })

  it("passes the session thinking preference when creating a session", async () => {
    const fetchSpy = mockFetch(jsonResponse({ session_id: "sess-1" }))
    const client = new BladeClient({ baseUrl: "http://x" })

    await client.sessions.createSessionWithRequest({
      intent: "对比不开启思考",
      enable_thinking: false,
    })

    expect(getRequestJson(fetchSpy)).toMatchObject({
      intent: "对比不开启思考",
      enable_thinking: false,
    })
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

  it("runs headless requests and returns schema business fields", async () => {
    mockFetch(jsonResponse({ session_id: "session-1" }))
    const client = new BladeClient({ baseUrl: "http://x" })
    const socket = new FakeSocket()
    vi.spyOn(client, "socket").mockReturnValue(socket as never)
    socket.onEmit("chat:send", () => {
      socket.dispatch("chat:end", {
        session_id: "session-1",
        status: "completed",
        result: { answer: "ok", err_msg: "" },
      })
    })

    await expect(
      client.headless.run<{ answer: string }>("run", {
        schema: { type: "object", properties: { answer: { type: "string" } } },
      }),
    ).resolves.toEqual({ answer: "ok" })

    expect(socket.emits).toContainEqual(["session:subscribe", { session_id: "session-1" }])
    expect(socket.emits).toContainEqual([
      "chat:send",
      {
        session_id: "session-1",
        message: "run",
        headless: true,
        output_schema: { type: "object", properties: { answer: { type: "string" } } },
        model: null,
      },
    ])
    expect(socket.emits).toContainEqual(["session:unsubscribe", { session_id: "session-1" }])
  })

  it("runs headless requests and returns text without schema", async () => {
    mockFetch(jsonResponse({ session_id: "session-1" }))
    const client = new BladeClient({ baseUrl: "http://x" })
    const socket = new FakeSocket()
    vi.spyOn(client, "socket").mockReturnValue(socket as never)
    socket.onEmit("chat:send", () => {
      socket.dispatch("chat:end", {
        session_id: "session-1",
        status: "completed",
        result: { result: "done", err_msg: "" },
      })
    })

    await expect(client.headless.run("run")).resolves.toBe("done")
  })

  it("runs headless requests in an existing session", async () => {
    const fetchSpy = mockFetch(jsonResponse({ session_id: "should-not-be-used" }))
    const client = new BladeClient({ baseUrl: "http://x" })
    const socket = new FakeSocket()
    vi.spyOn(client, "socket").mockReturnValue(socket as never)
    socket.onEmit("chat:send", () => {
      socket.dispatch("chat:end", {
        session_id: "session-existing",
        status: "completed",
        chat_run_id: "run-1",
        result: { result: "done", err_msg: "" },
      })
    })

    await expect(client.headless.runInSession("session-existing", "run")).resolves.toBe("done")

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(socket.emits).toContainEqual(["session:subscribe", { session_id: "session-existing" }])
    expect(socket.emits).toContainEqual([
      "chat:send",
      {
        session_id: "session-existing",
        message: "run",
        headless: true,
        output_schema: null,
        model: null,
      },
    ])
    expect(socket.emits).toContainEqual(["session:unsubscribe", { session_id: "session-existing" }])
  })

  it("runs headless requests and returns session metadata", async () => {
    mockFetch(jsonResponse({ session_id: "session-1" }))
    const client = new BladeClient({ baseUrl: "http://x" })
    const socket = new FakeSocket()
    vi.spyOn(client, "socket").mockReturnValue(socket as never)
    socket.onEmit("chat:send", () => {
      socket.dispatch("chat:end", {
        session_id: "session-1",
        status: "completed",
        chat_run_id: "run-1",
        result: { answer: "ok", err_msg: "" },
      })
    })

    await expect(
      client.headless.runWithSession<{ answer: string }>("run", {
        schema: { type: "object", properties: { answer: { type: "string" } } },
      }),
    ).resolves.toEqual({
      session_id: "session-1",
      chat_run_id: "run-1",
      result: { answer: "ok" },
    })
  })

  it("keeps session metadata when runWithSession cannot connect", async () => {
    mockFetch(jsonResponse({ session_id: "session-1" }))
    const client = new BladeClient({ baseUrl: "http://x" })
    const socket = new FakeSocket()
    socket.connected = false
    socket.connect = vi.fn(() => {
      socket.dispatch("connect_error", new Error("boom"))
    })
    vi.spyOn(client, "socket").mockReturnValue(socket as never)

    await expect(client.headless.runWithSession("run")).rejects.toMatchObject({
      detail: expect.objectContaining({ session_id: "session-1" }),
      message: "socket connection failed",
    })
  })

  it("rejects pre-start same-session system errors without consuming another run's chat end", async () => {
    const client = new BladeClient({ baseUrl: "http://x" })
    const socket = new FakeSocket()
    vi.spyOn(client, "socket").mockReturnValue(socket as never)
    socket.onEmit("chat:send", () => {
      socket.dispatch("system:error", {
        session_id: "session-existing",
        message: "Session already has an active chat",
      })
      socket.dispatch("chat:end", {
        session_id: "session-existing",
        status: "completed",
        chat_run_id: "other-run",
        result: { result: "wrong run", err_msg: "" },
      })
    })

    await expect(client.headless.runInSession("session-existing", "run")).rejects.toMatchObject({
      detail: expect.objectContaining({ session_id: "session-existing" }),
      message: "Session already has an active chat",
    })
    expect(socket.emits.some(([event]) => event === "chat:stop")).toBe(false)
  })

  it("rejects headless runs on err_msg", async () => {
    mockFetch(jsonResponse({ session_id: "session-1" }))
    const client = new BladeClient({ baseUrl: "http://x" })
    const socket = new FakeSocket()
    vi.spyOn(client, "socket").mockReturnValue(socket as never)
    socket.onEmit("chat:send", () => {
      socket.dispatch("chat:end", {
        session_id: "session-1",
        status: "completed",
        result: { result: "", err_msg: "无法完成" },
      })
    })

    await expect(client.headless.run("run")).rejects.toThrow("无法完成")
  })

  it("does not stop headless runs after failed chat end", async () => {
    mockFetch(jsonResponse({ session_id: "session-1" }))
    const client = new BladeClient({ baseUrl: "http://x" })
    const socket = new FakeSocket()
    vi.spyOn(client, "socket").mockReturnValue(socket as never)
    socket.onEmit("chat:send", () => {
      socket.dispatch("chat:end", {
        session_id: "session-1",
        status: "failed",
        chat_run_id: "run-1",
        result: { err_msg: "未通过 submit_result 交付最终结果" },
      })
    })

    const rejection = expect(client.headless.run("run")).rejects.toMatchObject({
      detail: expect.objectContaining({ session_id: "session-1", chat_run_id: "run-1" }),
      message: "未通过 submit_result 交付最终结果",
    })

    await rejection
    expect(socket.emits.some(([event]) => event === "chat:stop")).toBe(false)
    expect(socket.emits).toContainEqual(["session:unsubscribe", { session_id: "session-1" }])
  })

  it("rejects headless runs on system error", async () => {
    vi.useFakeTimers()
    mockFetch(jsonResponse({ session_id: "session-1" }))
    const client = new BladeClient({ baseUrl: "http://x" })
    const socket = new FakeSocket()
    vi.spyOn(client, "socket").mockReturnValue(socket as never)
    socket.onEmit("chat:send", () => {
      socket.dispatch("chat:start", { session_id: "session-1" })
      socket.dispatch("system:error", { session_id: "session-1", message: "boom" })
    })

    const run = client.headless.run("run")
    const rejection = expect(run).rejects.toThrow("boom")
    await vi.advanceTimersByTimeAsync(1_000)

    await rejection
    expect(socket.emits).toContainEqual(["chat:stop", { session_id: "session-1" }])
    vi.useRealTimers()
  })

  it("waits for chat end after terminal system errors", async () => {
    vi.useFakeTimers()
    mockFetch(jsonResponse({ session_id: "session-1" }))
    const client = new BladeClient({ baseUrl: "http://x" })
    const socket = new FakeSocket()
    vi.spyOn(client, "socket").mockReturnValue(socket as never)
    socket.onEmit("chat:send", () => {
      socket.dispatch("chat:start", { session_id: "session-1" })
      socket.dispatch("system:error", { session_id: "session-1", message: "empty output" })
      socket.dispatch("chat:end", {
        session_id: "session-1",
        status: "failed",
        result: { err_msg: "LLM 返回空响应" },
      })
    })

    await expect(client.headless.run("run")).rejects.toThrow("LLM 返回空响应")
    await vi.advanceTimersByTimeAsync(1_000)

    expect(socket.emits.some(([event]) => event === "chat:stop")).toBe(false)
    expect(socket.emits).toContainEqual(["session:unsubscribe", { session_id: "session-1" }])
    vi.useRealTimers()
  })

  it("ignores session-less system errors during headless runs", async () => {
    vi.useFakeTimers()
    mockFetch(jsonResponse({ session_id: "session-1" }))
    const client = new BladeClient({ baseUrl: "http://x" })
    const socket = new FakeSocket()
    vi.spyOn(client, "socket").mockReturnValue(socket as never)
    socket.onEmit("chat:send", () => {
      socket.dispatch("system:error", { message: "unrelated malformed socket request" })
      socket.dispatch("chat:end", {
        session_id: "session-1",
        status: "completed",
        result: { result: "done", err_msg: "" },
      })
    })

    await expect(client.headless.run("run")).resolves.toBe("done")
    await vi.advanceTimersByTimeAsync(1_000)

    expect(socket.emits.some(([event]) => event === "chat:stop")).toBe(false)
    vi.useRealTimers()
  })

  it("stops headless runs after timeout", async () => {
    vi.useFakeTimers()
    mockFetch(jsonResponse({ session_id: "session-1" }))
    const client = new BladeClient({ baseUrl: "http://x" })
    const socket = new FakeSocket()
    vi.spyOn(client, "socket").mockReturnValue(socket as never)

    const run = client.headless.run("run", { timeoutMs: 10 })
    const rejection = expect(run).rejects.toThrow("headless run timed out after 10ms")
    await vi.advanceTimersByTimeAsync(10)

    await rejection
    expect(socket.emits).toContainEqual(["chat:stop", { session_id: "session-1" }])
    expect(socket.emits).toContainEqual(["session:unsubscribe", { session_id: "session-1" }])
    expect(socket.emits.filter(([event]) => event === "chat:stop")).toHaveLength(1)
    vi.useRealTimers()
  })

  it("waits for chat stop ack", async () => {
    const client = new BladeClient({ baseUrl: "http://x" })
    const socket = new FakeSocket()
    vi.spyOn(client, "socket").mockReturnValue(socket as never)
    socket.onEmit("chat:stop", (ack) => {
      ack?.(null, { status: "interrupted" })
    })

    const agentSocket = new AgentSocket(client)

    await expect(agentSocket.stop("session-1")).resolves.toEqual({ status: "interrupted" })
    expect(socket.emits).toContainEqual(["chat:stop", { session_id: "session-1" }])
  })

  it("sends thinking override in chat payloads", () => {
    const client = new BladeClient({ baseUrl: "http://x" })
    const socket = new FakeSocket()
    vi.spyOn(client, "socket").mockReturnValue(socket as never)

    const agentSocket = new AgentSocket(client)
    agentSocket.send("session-1", "这轮关闭思考", "executing", undefined, {
      thinkingOverride: false,
    })

    expect(socket.emits).toContainEqual([
      "chat:send",
      {
        session_id: "session-1",
        message: "这轮关闭思考",
        mode: "executing",
        askuser_answer: undefined,
        model: undefined,
        thinking_override: false,
        whatif: undefined,
        replay_decision: undefined,
      },
    ])
  })
})

class FakeSocket {
  connected = true
  active = true
  io = { on: vi.fn() }
  emits: Array<[string, unknown]> = []
  private listeners = new Map<string, Set<(payload?: unknown) => void>>()
  private emitHandlers = new Map<
    string,
    (ack?: (err: Error | null, response?: Record<string, unknown>) => void) => void
  >()

  connect() {
    this.connected = true
    this.dispatch("connect", undefined)
  }

  on(event: string, handler: (payload?: unknown) => void) {
    const handlers = this.listeners.get(event) ?? new Set()
    handlers.add(handler)
    this.listeners.set(event, handlers)
    return this
  }

  off(event: string, handler: (payload?: unknown) => void) {
    this.listeners.get(event)?.delete(handler)
    return this
  }

  emit(
    event: string,
    payload: unknown,
    ack?: (err: Error | null, response?: Record<string, unknown>) => void,
  ) {
    this.emits.push([event, payload])
    this.emitHandlers.get(event)?.(ack)
    return this
  }

  timeout() {
    return this
  }

  onEmit(
    event: string,
    handler: (ack?: (err: Error | null, response?: Record<string, unknown>) => void) => void,
  ) {
    this.emitHandlers.set(event, handler)
  }

  dispatch(event: string, payload: unknown) {
    for (const handler of this.listeners.get(event) ?? []) {
      handler(payload)
    }
  }
}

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

function getRequestJson(fetchSpy: ReturnType<typeof mockFetch>) {
  const init = fetchSpy.mock.calls[0]?.[1] as RequestInit
  return JSON.parse(String(init.body)) as Record<string, unknown>
}

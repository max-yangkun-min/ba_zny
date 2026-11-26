import { describe, expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"

function fixture(statuses: number[], token?: string) {
  const paths: string[] = []
  let epoch = 1
  const expired = vi.fn()
  const passiveHeaders: Array<string | null> = []
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    passiveHeaders.push(new Headers(init?.headers).get("X-Blade-Browser-Session"))
    const path = new URL(String(input)).pathname
    paths.push(path)
    const status = statuses.shift()
    if (!status) throw new Error("unexpected request")
    return Response.json({ id: "alice", token: "new-socket" }, { status })
  })
  const client = new BladeClient({
    baseUrl: "https://ba.test", fetchImpl, token,
    browserSession: { epoch: () => epoch, userId: () => "alice", changed: vi.fn(), expired, socketVerified: vi.fn() },
  })
  return { client, expired, paths, fetchImpl, passiveHeaders, switchAccount: () => { epoch++ } }
}

describe("browser login recovery", () => {
  it("confirms expiry against BA after rejected renewal", async () => {
    const f = fixture([401, 401, 401, 401])
    await expect(f.client.fetch("GET", "/api/work")).rejects.toMatchObject({ status: 401 })
    expect(f.passiveHeaders).toEqual(Array(4).fill("passive"))
    expect(f.expired).toHaveBeenCalledOnce()
    expect(f.paths).toEqual(["/api/work", "/api/auth/me", "/api/auth/refresh", "/api/auth/me"])
  })

  it("leaves a business 401 alone while BA still recognizes the user", async () => {
    const f = fixture([401, 200])
    expect((await f.client.fetch("GET", "/api/work", { expectOk: false })).status).toBe(401)
    expect(f.expired).not.toHaveBeenCalled()
    expect(f.paths).toEqual(["/api/work", "/api/auth/me"])
  })

  it("keeps the login on temporary refresh failure", async () => {
    const f = fixture([401, 401, 502])
    await expect(f.client.fetch("GET", "/api/work")).rejects.toMatchObject({ status: 401 })
    expect(f.expired).not.toHaveBeenCalled()
    expect(f.paths).toHaveLength(3)
  })

  it("refreshes once and replays only for the confirmed original user", async () => {
    const f = fixture([401, 401, 200, 200, 200])
    expect((await f.client.fetch("POST", "/api/work")).status).toBe(200)
    expect(f.paths).toEqual(["/api/work", "/api/auth/me", "/api/auth/refresh", "/api/auth/me", "/api/work"])
    expect(f.expired).not.toHaveBeenCalled()
  })

  it.each([403, 503])("preserves login on /me %s", async status => {
    const f = fixture([401, status])
    await f.client.fetch("GET", "/api/work", { expectOk: false })
    expect(f.expired).not.toHaveBeenCalled()
    expect(f.paths).toHaveLength(2)
  })

  it("skips a PAT, a per-request Authorization header, and business 403", async () => {
    const pat = fixture([401], "sk-blade-v3-permanent")
    await pat.client.fetch("GET", "/api/work", { expectOk: false })
    expect(pat.paths).toEqual(["/api/work"])
    const f = fixture([401, 403])
    await f.client.fetch("GET", "/api/work", { expectOk: false, headers: { Authorization: "Bearer other" } })
    await f.client.fetch("GET", "/api/work", { expectOk: false })
    expect(f.paths).toEqual(["/api/work", "/api/work"])
    expect(f.expired).not.toHaveBeenCalled()
  })

  it("checks a saved browser Bearer without refreshing cookies", async () => {
    const f = fixture([401, 401], "sk-blade-v3-web-session")
    await f.client.fetch("GET", "/api/work", { expectOk: false })
    expect(f.paths).toEqual(["/api/work", "/api/auth/me"])
    expect(f.expired).toHaveBeenCalledOnce()
  })

  it("discards a /me rejection that completes after an account switch", async () => {
    const f = fixture([401])
    let complete!: (response: Response) => void
    f.fetchImpl.mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
    const pending = f.client.fetch("GET", "/api/work", { expectOk: false })
    await vi.waitFor(() => expect(complete).toBeDefined())
    f.switchAccount()
    complete(new Response(null, { status: 401 }))
    await pending
    expect(f.fetchImpl).toHaveBeenCalledTimes(2)
    expect(f.expired).not.toHaveBeenCalled()
  })

  it("does not replay a write when a renewed cookie belongs to another user", async () => {
    const f = fixture([401, 401, 200, 200])
    f.client.options.browserSession!.userId = () => "other"
    const response = await f.client.fetch("POST", "/api/work", { expectOk: false })
    expect(response.status).toBe(401)
    expect(f.paths.filter(path => path === "/api/work")).toHaveLength(1)
    expect(f.expired).not.toHaveBeenCalled()
  })

  it("shares one /me check across concurrent resource failures", async () => {
    const f = fixture([401, 401, 401], "sk-blade-v3-web-session")
    await Promise.all(["/first", "/second"].map(path => f.client.fetch("GET", path, { expectOk: false })))
    expect(f.paths).toEqual(["/first", "/second", "/api/auth/me"])
    expect(f.expired).toHaveBeenCalledOnce()
  })

  it("checks a final XHR upload 401", async () => {
    class Upload {
      upload = {}
      status = 401
      statusText = "Unauthorized"
      responseText = ""
      onload?: () => void
      open() {}
      setRequestHeader() {}
      getAllResponseHeaders() { return "" }
      send() { this.onload?.() }
    }
    const f = fixture([401, 401, 401])
    const client = new BladeClient({ ...f.client.options, fetchImpl: undefined })
    vi.stubGlobal("XMLHttpRequest", Upload)
    vi.stubGlobal("fetch", f.fetchImpl)
    try {
      await expect(client.formData("POST", "/api/upload", new FormData(), { onUploadProgress: vi.fn() })).rejects.toMatchObject({ status: 401 })
      expect(f.expired).toHaveBeenCalledOnce()
      expect(f.paths).toEqual(["/api/auth/me", "/api/auth/refresh", "/api/auth/me"])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("does not probe or replay an old request after an account switch", async () => {
    const f = fixture([401])
    const pending = f.client.fetch("POST", "/api/work", { expectOk: false })
    f.switchAccount()
    await pending
    expect(f.paths).toEqual(["/api/work"])
    expect(f.expired).not.toHaveBeenCalled()
  })
})

it.each(["disconnect", "connect_error"] as const)("confirms socket %s against the current browser login", async event => {
  const f = fixture([401, 401, 401])
  const socket = f.client.socket()
  vi.spyOn(socket, "connect").mockReturnValue(socket)
  f.client.hub.ensureConnected()
  if (typeof socket.auth !== "function") throw new Error("expected handshake callback")
  socket.auth(() => {})
  if (event === "disconnect") {
    for (const handler of socket.listeners("disconnect")) handler("io server disconnect")
  } else {
    const error = Object.assign(new Error("unauthorized"), { data: { status: 401 } })
    for (const handler of socket.listeners("connect_error")) handler(error)
  }
  await vi.waitFor(() => expect(f.expired).toHaveBeenCalledOnce())
  expect(f.paths).toEqual(["/api/auth/me", "/api/auth/refresh", "/api/auth/me"])
})

it("restores a socket with the verified replacement cookie credential", async () => {
  const f = fixture([200])
  const host = f.client.options.browserSession!
  const client = new BladeClient({ ...f.client.options, socketToken: () => "old-socket" })
  const socket = client.socket()
  vi.spyOn(socket, "connect").mockReturnValue(socket)
  client.hub.ensureConnected()
  if (typeof socket.auth !== "function") throw new Error("expected handshake callback")
  socket.auth(() => {})
  for (const handler of socket.listeners("disconnect")) handler("io server disconnect")
  await vi.waitFor(() => expect(host.socketVerified).toHaveBeenCalledWith(expect.objectContaining({ token: "new-socket" })))
  expect(f.expired).not.toHaveBeenCalled()
})

it.each(["sdk", "starting"] as const)("isolates per-request credentials before %s fallback", async mode => {
  const f = fixture([401, 401, 401])
  const host = f.client.options.browserSession!
  host.epoch = () => null
  const client = new BladeClient({ ...f.client.options, browserSession: mode === "sdk" ? undefined : host })
  for (const options of [{ headers: { Authorization: "Bearer independent" } }, { credentials: "omit" as const }]) {
    await client.fetch("GET", "/api/work", { ...options, expectOk: false })
  }
  await client.fetch("GET", "/api/work?token=independent", { expectOk: false })
  expect(f.paths).toEqual(["/api/work", "/api/work", "/api/work"])
})

it("retires A's client before the next write when the cookie now selects B", async () => {
  const f = fixture([401, 200, 200])
  f.client.options.browserSession!.userId = () => "previous"
  const changed = vi.fn()
  Object.assign(f.client.options.browserSession!, { changed })
  await f.client.fetch("GET", "/api/work", { expectOk: false })
  await expect(f.client.fetch("POST", "/api/sessions")).rejects.toThrow()
  expect(changed).toHaveBeenCalledOnce()
  expect(f.paths).toEqual(["/api/work", "/api/auth/me"])
})

it.each(["disconnect", "connect_error"] as const)("recovers a wanted socket after a temporary /me failure on %s", async event => {
  vi.useFakeTimers()
  try {
    const f = fixture([503, 200])
    const client = new BladeClient({ ...f.client.options, socketToken: "new-socket" })
    const socket = client.socket()
    const connect = vi.spyOn(socket, "connect").mockReturnValue(socket)
    client.hub.ensureConnected()
    if (typeof socket.auth !== "function") throw new Error("expected handshake callback")
    socket.auth(() => {})
    connect.mockClear()
    if (event === "disconnect") {
      for (const handler of socket.listeners("disconnect")) handler("io server disconnect")
    } else {
      const error = Object.assign(new Error("unauthorized"), { data: { status: 401 } })
      for (const handler of socket.listeners("connect_error")) handler(error)
    }
    await vi.advanceTimersByTimeAsync(0)
    expect(connect).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(6500)
    expect(f.paths).toEqual(["/api/auth/me", "/api/auth/me"])
    expect(connect).toHaveBeenCalledOnce()
    expect(f.expired).not.toHaveBeenCalled()
  } finally { vi.useRealTimers() }
})

it("does not reconnect after the host has withdrawn demand", async () => {
  vi.useFakeTimers()
  try {
    const f = fixture([503, 200])
    const socket = f.client.socket()
    const connect = vi.spyOn(socket, "connect").mockReturnValue(socket)
    f.client.hub.ensureConnected()
    if (typeof socket.auth !== "function") throw new Error("expected handshake callback")
    socket.auth(() => {})
    for (const handler of socket.listeners("disconnect")) handler("io server disconnect")
    await vi.advanceTimersByTimeAsync(0)
    f.client.hub.disconnect()
    connect.mockClear()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(connect).not.toHaveBeenCalled()
    expect(f.paths).toEqual(["/api/auth/me"])
  } finally { vi.useRealTimers() }
})

it.each(["alice", "bob"])("restores embedded Cookie subscriptions only for the disconnected user (%s)", async original => {
  vi.useFakeTimers()
  try {
    const f = fixture([200])
    const client = new BladeClient({ baseUrl: f.client.options.baseUrl, fetchImpl: f.fetchImpl })
    const socket = client.socket()
    const connect = vi.spyOn(socket, "connect").mockReturnValue(socket)
    const command = vi.spyOn(client, "requestCommand").mockResolvedValue({ ok: true })
    client.hub.watchStatus("chat")
    if (typeof socket.auth !== "function") throw new Error("expected handshake callback")
    socket.auth(() => {})
    for (const handler of socket.listeners("connect")) handler()
    connect.mockClear()
    command.mockClear()
    for (const handler of socket.listeners("auth:login_rejected")) handler({ user_id: original })
    for (const handler of socket.listeners("disconnect")) handler("io server disconnect")
    await vi.advanceTimersByTimeAsync(6000)
    expect(f.paths).toEqual(["/api/auth/me"])
    expect(f.passiveHeaders).toEqual(["passive"])
    if (original === "alice") {
      expect(connect).toHaveBeenCalledOnce()
      const handshake = vi.fn()
      socket.auth(handshake)
      expect(handshake).toHaveBeenCalledWith({ token: "new-socket" })
      for (const handler of socket.listeners("connect")) handler()
      expect(command).toHaveBeenCalledWith("session:subscribe", expect.objectContaining({ session_id: "chat" }), 5000)
    } else {
      expect(connect).not.toHaveBeenCalled()
      expect(command).not.toHaveBeenCalled()
    }
  } finally { vi.useRealTimers() }
})

it("retries on the same page after refresh quota becomes available", async () => {
  const f = fixture([401, 401, 429, 401, 401, 200, 200, 200])
  expect((await f.client.fetch("GET", "/resource", { expectOk: false })).status).toBe(401)
  expect(f.expired).not.toHaveBeenCalled()
  expect((await f.client.fetch("GET", "/resource")).status).toBe(200)
  expect(f.expired).not.toHaveBeenCalled()
})

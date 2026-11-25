import { describe, expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"

describe("BladeClient 鉴权通道", () => {
  it("通过类型化 models resource 读取模型目录", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({ default: "qwen", models: [{ id: "qwen", label: "千问" }] }),
    )
    const client = new BladeClient({ baseUrl: "https://blade.example.com", fetchImpl })

    await expect(client.models.list()).resolves.toEqual({
      default: "qwen",
      models: [{ id: "qwen", label: "千问" }],
    })
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://blade.example.com/api/config/models",
      expect.objectContaining({ method: "GET" }),
    )
  })

  it("通过会话资源搜索自己拥有的对话和文件", async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer pat-test")
      expect(new Headers(init?.headers).get("x-blade-client")).toMatch(/^agent-client\//)
      return Response.json({ items: [], truncated: false, indexing: true })
    })
    const client = new BladeClient({
      baseUrl: "https://blade.example.com",
      token: "pat-test",
      fetchImpl,
    })

    await expect(
      client.sessions.searchOwnedContent({ q: " 项目 报告 ", limit: 25 }),
    ).resolves.toEqual({ items: [], truncated: false, indexing: true })
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://blade.example.com/api/search?q=%E9%A1%B9%E7%9B%AE+%E6%8A%A5%E5%91%8A&limit=25",
      expect.objectContaining({ method: "GET" }),
    )
  })

  it("仅 socket 持有短期 token 时，REST 401 仍通过 cookie 刷新后重试", async () => {
    let apiAttempts = 0
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith("/api/auth/refresh")) {
        expect(new Headers(init?.headers).get("x-blade-client")).toMatch(/^agent-client\//)
        expect(new Headers(init?.headers).has("authorization")).toBe(false)
        return new Response(null, { status: 204 })
      }
      apiAttempts += 1
      const headers = new Headers(init?.headers)
      expect(headers.has("authorization")).toBe(false)
      return new Response(null, { status: apiAttempts === 1 ? 401 : 204 })
    })
    const client = new BladeClient({
      baseUrl: "https://blade.example.com",
      token: () => null,
      socketToken: () => "cookie-socket-token",
      fetchImpl,
    })

    const response = await client.fetch("GET", "/api/sessions")

    expect(response.status).toBe(204)
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it("后端地址变化并替换 socket 时通知高级集成层", () => {
    const client = new BladeClient({ baseUrl: "https://old.example.com" })
    const disposeAll = vi.spyOn(client.hub, "disposeAll")
    const oldSocket = client.socket()
    let replacement: ReturnType<BladeClient["socket"]> | null = null
    client.onSocketReplaced(() => {
      replacement = client.socket()
    })

    client.setBaseUrl("https://new.example.com")

    expect(disposeAll).toHaveBeenCalledOnce()
    expect(replacement).not.toBeNull()
    expect(replacement).not.toBe(oldSocket)
  })

  it("以开发者声明的命令名上传应用 CLI", async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const form = init?.body as FormData
      expect(form.get("command")).toBe("library")
      expect(form.get("runtime")).toBe("python")
      expect(form.get("file")).toBeInstanceOf(Blob)
      return Response.json({
        command: "library",
        runtime: "python",
        digest: "sha256-test",
      })
    })
    const client = new BladeClient({ baseUrl: "https://blade.example.com", fetchImpl })

    await expect(
      client.sessions.attachAppCli("session-1", {
        command: "library",
        runtime: "python",
        source: new Blob(["print('ok')"]),
      }),
    ).resolves.toMatchObject({ command: "library", runtime: "python" })
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://blade.example.com/api/sessions/session-1/app-cli",
      expect.objectContaining({ method: "POST" }),
    )
  })
})

describe("会话历史定位接口", () => {
  it("collects projected pages in order and keeps the latest copy of an overlapping turn", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const before = new URL(String(input)).searchParams.get("before")
      return Response.json(before === "two" ? {
        turns: [{ turn_id: "one" }, { turn_id: "two", version: "older" }],
        next_before: null,
      } : {
        turns: [{ turn_id: "two", version: "latest" }, { turn_id: "three" }],
        next_before: "two",
      })
    })
    const client = new BladeClient({ baseUrl: "https://blade.example.com", fetchImpl })
    await expect(client.sessions.getSessionTurns("s1")).resolves.toEqual([
      { turn_id: "one" }, { turn_id: "two", version: "latest" }, { turn_id: "three" },
    ])
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it("requests the share projection without credentials", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ turns: [{ turn_id: "one" }] }))
    const client = new BladeClient({ baseUrl: "https://blade.example.com", fetchImpl })
    await expect(client.sessions.getSharedSession("a/b")).resolves.toEqual([{ turn_id: "one" }])
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://blade.example.com/api/share/a%2Fb?format=turns&plan_format=graph",
      expect.objectContaining({ credentials: "omit" }),
    )
  })

  it("fromEntryId 走 from_entry_id，目录回驼峰字段", async () => {
    const urls: string[] = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      urls.push(url)
      if (url.includes("/turn-index")) {
        return Response.json({
          session_id: "s1",
          items: [
            { entry_id: "e1", preview: "第一问", created_at: "2026-09-14T10:00:00Z" },
            { entry_id: "e2", preview: "", created_at: null },
          ],
        })
      }
      return Response.json({ turns: [], next_before: "e2", current_mode: "planning" })
    })
    const client = new BladeClient({ baseUrl: "https://blade.example.com", fetchImpl })

    await expect(
      client.sessions.getSessionTurnsPage("s1", { fromEntryId: "e2" }),
    ).resolves.toEqual({ turns: [], nextBefore: "e2", currentMode: "planning" })
    await expect(client.sessions.getSessionTurnIndex("s1")).resolves.toEqual({
      sessionId: "s1",
      items: [
        { entryId: "e1", preview: "第一问", createdAt: "2026-09-14T10:00:00Z" },
        { entryId: "e2", preview: "", createdAt: null },
      ],
    })

    expect(urls[0]).toBe("https://blade.example.com/api/sessions/s1/turns?plan_format=graph&from_entry_id=e2")
    expect(urls[1]).toBe("https://blade.example.com/api/sessions/s1/turn-index")
  })
})


describe("host command transport", () => {
  it("routes sends and queue operations through the host and preserves their acknowledgements", async () => {
    const ack = { status: "accepted" }
    const transport = vi.fn(async () => ack)
    const client = new BladeClient({ baseUrl: "http://example.test", commandTransport: transport })
    const socket = vi.spyOn(client, "socket")
    for (const event of ["chat:append", "chat:append", "chat:queue:resume"]) {
      await expect(client.requestCommand(event, { session_id: "s" }, 100)).resolves.toBe(ack)
      expect(transport).toHaveBeenLastCalledWith(event, { session_id: "s" }, expect.any(Function))
    }
    expect(socket).not.toHaveBeenCalled()
  })

  it("propagates takeover rejection instead of falling back to the socket", async () => {
    const client = new BladeClient({ baseUrl: "http://example.test", commandTransport: async () => { throw new Error("paused") } })
    const socket = vi.spyOn(client, "socket")
    await expect(client.requestCommand("chat:append", {}, 100)).rejects.toThrow("paused")
    expect(socket).not.toHaveBeenCalled()
  })
})

 it("不会向外部地址发送平台客户端标识", async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(new Headers(init?.headers).has("x-blade-client")).toBe(false)
      return new Response(null, { status: 204 })
    })
    const client = new BladeClient({ baseUrl: "https://blade.example.com", fetchImpl })
    await client.fetch("GET", "https://external.example.com/public")
  })

it("匿名客户端只携带会话凭证，不继承账号令牌或尝试刷新登录", async () => {
  const id = "00112233-4455-4677-8899-aabbccddeeff"
  const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ba-anonymous-${id}`)
    return Response.json({ detail: "expired" }, { status: 401 })
  })
  const commandTransport = vi.fn(async () => ({ ok: true }))
  const authenticated = new BladeClient({ baseUrl: "https://blade.example.com", token: "creator-pat", socketToken: "creator-socket", fetchImpl, commandTransport })
  const anonymous = authenticated.forAnonymousSession(id)
  expect(anonymous.hasToken()).toBe(true)
  expect(anonymous.token).toBe(`ba-anonymous-${id}`)
  expect(anonymous.buildAuthedUrl(`/api/sessions/${id}/files/result.txt`)).toContain(`token=ba-anonymous-${id}`)
  await expect(anonymous.sessions.getSession(id)).rejects.toThrow()
  expect(fetchImpl).toHaveBeenCalledTimes(1)
  expect(authenticated.token).toBe("creator-pat")
  await anonymous.requestCommand("chat:append", { session_id: id, message: "hello" }, 10)
  expect(commandTransport).toHaveBeenCalledWith("chat:append", { session_id: id, message: "hello" }, expect.any(Function), { anonymousSessionId: id })
})


describe("Cookie 登出与续期", () => {
  it("登出等待在途续期，退出期间的新 401 不启动续期", async () => {
    let resolveRefresh!: (response: Response) => void
    let resolveLogout!: (response: Response) => void
    const calls: string[] = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname
      calls.push(path)
      if (path === "/api/auth/refresh") return new Promise<Response>((resolve) => { resolveRefresh = resolve })
      if (path === "/api/auth/logout") return new Promise<Response>((resolve) => { resolveLogout = resolve })
      return new Response(null, { status: 401 })
    })
    const client = new BladeClient({ baseUrl: "https://blade.example.com", token: () => null, fetchImpl })
    const request = client.fetch("GET", "/api/auth/me", { expectOk: false })
    await vi.waitFor(() => expect(resolveRefresh).toBeDefined())
    const logout = client.auth.logout()
    await client.fetch("GET", "/api/sessions", { expectOk: false })
    expect(calls.filter((path) => path === "/api/auth/refresh")).toHaveLength(1)
    expect(calls).not.toContain("/api/auth/logout")
    resolveRefresh(Response.json({ ok: true }))
    await vi.waitFor(() => expect(resolveLogout).toBeDefined())
    resolveLogout(Response.json({ logout_url: "" }))
    await logout
    await request
    expect(calls.indexOf("/api/auth/logout")).toBeGreaterThan(calls.indexOf("/api/auth/refresh"))
  })
})

describe("BladeClient REST 错误", () => {
  it.each([
    [401, "未登录或凭证已失效"],
    [403, "当前账号无权访问该资源"],
  ])("HTTP %s 保留服务端原因与鉴权指引", async (status, guidance) => {
    const client = new BladeClient({
      baseUrl: "https://blade.example.com",
      token: "pat-test",
      fetchImpl: async () => Response.json({ detail: { user_message: "凭证不可用" } }, { status }),
    })
    await expect(client.fetch("GET", "/api/config/models")).rejects.toMatchObject({
      name: "BladeApiError",
      status,
      message: expect.stringMatching(new RegExp(`^凭证不可用.*${guidance}`)),
    })
  })
})

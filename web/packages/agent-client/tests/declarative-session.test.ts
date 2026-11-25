import { describe, expect, it, vi } from "vitest"
import { BladeClient, SessionSetupError, type AgentSession } from "../src"

describe("声明式会话", () => {
  it("创建和配置更新直接提交方案文件，不走临时上传", async () => {
    const files = [{ path: "solution.yaml", content: "id: demo" }]
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body)).session_solution_files).toEqual(files)
      return Response.json({ session_id: "s1", version: "v1" })
    })
    const client = new BladeClient({ baseUrl: "https://blade.example.com", fetchImpl })
    await client.sessions.createSessionWithRequest({ session_solution_files: files })
    await client.sessions.updateSessionConfiguration("s1", { version: "v1", session_solution_files: files })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it.each([undefined, "ui", "sdk"] as const)("创建时仅传递非默认应用归属 %s，不依赖 headless", async (initiator) => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body))
      expect(payload.enabled_plugin_ids).toEqual(["demo-plugin"])
      if (initiator === "ui") expect(payload.initiator).toBe("ui")
      else expect(payload).not.toHaveProperty("initiator")
      return Response.json({ session_id: "s1" })
    })
    const client = new BladeClient({ baseUrl: "https://blade.example.com", fetchImpl })
    await client.sessions.createSessionWithRequest({ initiator, enabled_plugin_ids: ["demo-plugin"] })
  })

  it.each(["request", "shortcut", "profile", "connected", "declared"] as const)(
    "%s 入口在不接受冗余默认字段的旧服务端仍能创建并读取会话", async (entry) => {
      const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "POST") {
          const body = JSON.parse(String(init.body))
          const extra = ["initiator", "compaction_preference"].find((key) => key in body)
          if (extra) return Response.json({ detail: [{
            type: "extra_forbidden", loc: ["body", extra], msg: "Extra inputs are not permitted",
          }] }, { status: 422 })
          expect(body.intent).toBe("")
          return Response.json({ session_id: "s1" })
        }
        expect(String(input)).toBe("https://blade.example.com/api/sessions/s1")
        return Response.json({ id: "s1" })
      })
      const client = new BladeClient({ baseUrl: "https://blade.example.com", fetchImpl })
      vi.spyOn(client.sessions, "connect").mockResolvedValue({ sessionId: "s1" } as AgentSession)
      let sessionId: string
      if (entry === "shortcut") sessionId = (await client.sessions.createSession()).session_id
      else if (entry === "profile") sessionId = (await client.sessions.createWithProfile({ intent: "", profile: {} })).session_id
      else if (entry === "connected") sessionId = (await client.sessions.create()).sessionId
      else if (entry === "declared") sessionId = (await client.sessions.create({ config: {} })).sessionId
      else sessionId = (await client.sessions.createSessionWithRequest({
        intent: "", solution_id: "general_chat", model: "deepseek-4.1-flash",
      })).session_id

      expect(sessionId).toBe("s1")
      expect(await client.sessions.getSession(sessionId)).toMatchObject({ id: sessionId })
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    },
  )

  it.each([undefined, "default", "economical"] as const)(
    "普通和声明式创建仅提交非默认压缩偏好 %s", async (preference) => {
      const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const payload = JSON.parse(String(init?.body))
        if (preference === "economical") expect(payload.compaction_preference).toBe("economical")
        else expect(payload).not.toHaveProperty("compaction_preference")
        return Response.json({ session_id: "s1" })
      })
      const client = new BladeClient({ baseUrl: "https://blade.example.com", fetchImpl })
      vi.spyOn(client.sessions, "connect").mockResolvedValue({ sessionId: "s1" } as AgentSession)
      await client.sessions.createSessionWithRequest({ compaction_preference: preference })
      await client.sessions.create({ config: { compactionPreference: preference } })
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    },
  )

  it("保留正式 Solution 来源筛选参数", async () => {
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input))
      expect(url.searchParams.get("solution_registry_id")).toBe("acme/expense-review")
      expect(url.searchParams.has("solution_id")).toBe(false)
      return Response.json({ items: [], total: 0, limit: 20, offset: 0 })
    })
    const client = new BladeClient({ baseUrl: "https://blade.example.com", fetchImpl })

    await client.sessions.listSessionsPaginated({
      limit: 20,
      offset: 0,
      solution_registry_id: "acme/expense-review",
    })

    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it("保持 solution_id 调用方式并在 wire 层发送结构化 Hub ref", async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        solution_ref: { source: "hub", org: "acme", name: "expense-review" },
      })
      expect(JSON.parse(String(init?.body))).not.toHaveProperty("solution_id")
      return Response.json({ session_id: "session-1" })
    })
    const client = new BladeClient({ baseUrl: "https://blade.example.com", fetchImpl })

    await client.sessions.createSessionWithRequest({ solution_id: "acme/expense-review" })

    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it("接受结构化 solution_ref 并原样发送", async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        solution_ref: { source: "hub", org: "acme", name: "expense-review" },
      })
      expect(JSON.parse(String(init?.body))).not.toHaveProperty("solution_id")
      return Response.json({ session_id: "session-1" })
    })
    const client = new BladeClient({ baseUrl: "https://blade.example.com", fetchImpl })

    await client.sessions.createSessionWithRequest({
      solution_ref: { source: "hub", org: "acme", name: "expense-review" },
    })

    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it("可从已有会话复制完整 Solution 运行快照", async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        solution_snapshot_session_id: "source-session",
      })
      return Response.json({ session_id: "copied-session" })
    })
    const client = new BladeClient({ baseUrl: "https://blade.example.com", fetchImpl })

    await client.sessions.createSessionWithRequest({
      solution_snapshot_session_id: "source-session",
    })

    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it("导入会话时可显式沿用已有运行快照", async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const form = init?.body as FormData
      expect(form.get("solution_snapshot_session_id")).toBe("source-session")
      expect(form.has("solution_id")).toBe(false)
      return Response.json({ session_id: "imported-session" })
    })
    const client = new BladeClient({ baseUrl: "https://blade.example.com", fetchImpl })

    await client.sessions.importSession(
      new File(["zip"], "session.zip"),
      "session",
      { solution_snapshot_session_id: "source-session" },
    )

    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it("导入会话时使用结构化正式 Solution ref", async () => {
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const form = init?.body as FormData
      expect(form.get("solution_ref")).toBe(
        JSON.stringify({ source: "hub", org: "acme", name: "review" }),
      )
      expect(form.has("solution_id")).toBe(false)
      return Response.json({ session_id: "imported-session" })
    })
    const client = new BladeClient({ baseUrl: "https://blade.example.com", fetchImpl })

    await client.sessions.importSession(new File(["zip"], "session.zip"), "session", {
      solution_ref: { source: "hub", org: "acme", name: "review" },
    })

    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it("按 Solution → 会话 → Skill 的顺序准备完整会话", async () => {
    const calls: string[] = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      calls.push(`${method} ${url}`)
      if (url.endsWith("/api/session-assets/solutions")) {
        expect(JSON.parse(String(init?.body))).toEqual({
          files: [
            { path: "solution.yaml", content: "id: resume-assistant" },
            { path: "roles/resume-writer/AGENTS.md.j2", content: "写简历" },
          ],
        })
        return Response.json({ asset_id: "asset-1" })
      }
      if (url.endsWith("/api/sessions") && method === "POST") {
        expect(JSON.parse(String(init?.body))).toMatchObject({
          session_solution_asset_id: "asset-1",
          biz_role_id: "resume-writer",
          model: "qwen3.5-122b-int4",
          mcp_sources: [{ id: "research", url: "blade-rpc://research", bearer_token: "test-scoped-capability", exposure: "lazy" }],
        })
        return Response.json({ session_id: "session-1" })
      }
      if (url.endsWith("/api/sessions/session-1/skills:upload")) {
        expect(JSON.parse(String(init?.body))).toEqual({
          name: "demo/resume",
          files: [{ path: "SKILL.md", content: "# 简历" }],
        })
        return Response.json({ name: "demo/resume", file_count: 1 })
      }
      if (url.endsWith("/api/session-assets/solutions/asset-1") && method === "DELETE") {
        return Response.json({ deleted: true })
      }
      throw new Error(`unexpected request: ${method} ${url}`)
    })
    const client = new BladeClient({ baseUrl: "https://blade.example.com", fetchImpl })
    const connected = { sessionId: "session-1" } as AgentSession
    vi.spyOn(client.sessions, "connect").mockResolvedValue(connected)

    const result = await client.sessions.create({
      solution: {
        files: [
          { path: "solution.yaml", content: "id: resume-assistant" },
          { path: "roles/resume-writer/AGENTS.md.j2", content: "写简历" },
        ],
        role: "resume-writer",
      },
      skills: [
        {
          name: "demo/resume",
          files: [{ path: "SKILL.md", content: "# 简历" }],
        },
      ],
      config: { model: "qwen3.5-122b-int4", mcpSources: [{ id: "research", url: "blade-rpc://research", bearer_token: "test-scoped-capability", exposure: "lazy" }] },
    })

    expect(result).toBe(connected)
    expect(calls).toEqual([
      "POST https://blade.example.com/api/session-assets/solutions",
      "POST https://blade.example.com/api/sessions",
      "POST https://blade.example.com/api/sessions/session-1/skills:upload",
      "DELETE https://blade.example.com/api/session-assets/solutions/asset-1",
    ])
  })

  it("在请求前校验 Skill，并指出失败阶段", async () => {
    const fetchImpl = vi.fn(async () => Response.json({}))
    const client = new BladeClient({ baseUrl: "https://blade.example.com", fetchImpl })

    const promise = client.sessions.create({
      skills: [{ name: "invalid", files: [{ path: "README.md", content: "x" }] }],
    })

    await expect(promise).rejects.toMatchObject({
      name: "SessionSetupError",
      stage: "skill",
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("在请求前校验 Solution 文本文件", async () => {
    const fetchImpl = vi.fn(async () => Response.json({}))
    const client = new BladeClient({ baseUrl: "https://blade.example.com", fetchImpl })

    await expect(client.sessions.create({
      solution: { files: [{ path: "../solution.yaml", content: "id: bad" }] },
    })).rejects.toMatchObject({
      name: "SessionSetupError",
      stage: "solution",
    })
    await expect(client.sessions.create({
      solution: { files: [{ path: "README.md", content: "missing manifest" }] },
    })).rejects.toThrow("缺少根目录 solution.yaml")
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it("会话创建失败时释放已准备的 Solution", async () => {
    const calls: string[] = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      calls.push(`${method} ${url}`)
      if (url.endsWith("/api/session-assets/solutions") && method === "POST") {
        return Response.json({ asset_id: "asset-failed" })
      }
      if (url.endsWith("/api/sessions") && method === "POST") {
        return Response.json({ detail: "model 不存在" }, { status: 422 })
      }
      if (url.endsWith("/api/session-assets/solutions/asset-failed") && method === "DELETE") {
        return Response.json({ deleted: true })
      }
      throw new Error(`unexpected request: ${method} ${url}`)
    })
    const client = new BladeClient({ baseUrl: "https://blade.example.com", fetchImpl })

    const promise = client.sessions.create({
      solution: { files: [{ path: "solution.yaml", content: "id: resume-assistant" }] },
      config: { model: "missing-model" },
    })

    await expect(promise).rejects.toMatchObject({ stage: "session" })
    await expect(promise).rejects.toThrow("临时 Solution 已清理")
    expect(calls.at(-1)).toBe(
      "DELETE https://blade.example.com/api/session-assets/solutions/asset-failed",
    )
  })

  it("Skill 安装失败时清理半成品会话并保留排错信息", async () => {
    const calls: string[] = []
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? "GET"
      calls.push(`${method} ${url}`)
      if (url.endsWith("/api/session-assets/solutions") && method === "POST") {
        return Response.json({ asset_id: "asset-broken" })
      }
      if (url.endsWith("/api/sessions") && method === "POST") {
        return Response.json({ session_id: "session-broken" })
      }
      if (url.endsWith("/skills:upload")) {
        return Response.json({ detail: "SKILL.md frontmatter 无效" }, { status: 422 })
      }
      if (url.endsWith("/api/sessions/session-broken") && method === "DELETE") {
        return Response.json({ deleted: true })
      }
      if (url.endsWith("/api/session-assets/solutions/asset-broken") && method === "DELETE") {
        return Response.json({ deleted: true })
      }
      throw new Error(`unexpected request: ${method} ${url}`)
    })
    const client = new BladeClient({ baseUrl: "https://blade.example.com", fetchImpl })

    let error: unknown
    try {
      await client.sessions.create({
        solution: { files: [{ path: "solution.yaml", content: "id: broken" }] },
        skills: [{ name: "demo/resume", files: [{ path: "SKILL.md", content: "bad" }] }],
      })
    } catch (caught) {
      error = caught
    }

    expect(error).toBeInstanceOf(SessionSetupError)
    expect(error).toMatchObject({ stage: "skill", sessionId: "session-broken" })
    expect((error as Error).message).toContain("未完成的会话已清理")
    expect(calls).toContain("DELETE https://blade.example.com/api/sessions/session-broken")
    expect(calls).toContain(
      "DELETE https://blade.example.com/api/session-assets/solutions/asset-broken",
    )
  })
})

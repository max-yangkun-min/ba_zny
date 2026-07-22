import { describe, expect, it, vi } from "vitest"
import { BladeClient, SessionSetupError, type AgentSession } from "../src"

describe("声明式会话", () => {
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
      config: { model: "qwen3.5-122b-int4" },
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

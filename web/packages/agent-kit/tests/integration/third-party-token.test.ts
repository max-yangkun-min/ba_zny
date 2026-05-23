import { afterEach, describe, expect, it, vi } from "vitest"
import { BladeClient } from "../../src/client"

describe("third-party Bearer token integration", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("uses the constructor token for a complete BladeClient resource call", async () => {
    const fetchSpy = vi.spyOn(global, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          items: [{ id: "session-1", intent: "demo" }],
          total: 1,
          limit: 100,
          offset: 0,
        }),
        {
          headers: { "content-type": "application/json" },
        },
      ),
    )
    const client = new BladeClient({
      baseUrl: "https://blade.example.com",
      token: "sk-blade-test",
    })

    const sessions = await client.sessions.listSessions()

    expect(sessions).toEqual([{ id: "session-1", intent: "demo" }])
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://blade.example.com/api/sessions?limit=100&offset=0",
      expect.objectContaining({
        credentials: "include",
        method: "GET",
      }),
    )
    const init = fetchSpy.mock.calls[0]?.[1] as RequestInit
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer sk-blade-test")
  })
})

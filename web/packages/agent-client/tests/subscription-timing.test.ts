import { expect, it, vi } from "vitest"
import { BladeClient } from "../src/blade-client"

it("times subscription acknowledgements without logging the payload or changing the result", async () => {
  const debug = vi.spyOn(console, "debug").mockImplementation(() => {})
  const client = new BladeClient({
    baseUrl: "https://blade.example.com",
    commandTransport: async () => ({ ok: true }),
  })
  try {
    const reply = await client.requestCommand("session:subscribe", { session_id: "private-session" }, 5000)
    expect(reply).toEqual({ ok: true })
    expect(debug).toHaveBeenCalledWith("[BA SDK] subscription", {
      event: "session:subscribe", result: "received", durationMs: expect.any(Number), timeoutMs: 5000,
    })
    expect(JSON.stringify(debug.mock.calls)).not.toContain("private-session")
    await client.requestCommand("chat:send", {}, 5000)
    expect(debug).toHaveBeenCalledTimes(1)
  } finally {
    debug.mockRestore()
  }
})

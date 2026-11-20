// @vitest-environment jsdom
import { readFileSync } from "node:fs"
import { expect, it, vi } from "vitest"

it("runs case samples including follow-up and duplicate, pauses on limits, and stops when closed", async () => {
  vi.useFakeTimers()
  const html = readFileSync("../../../builtin/packs/styles/case-desk/ui/board.html", "utf8")
  document.body.innerHTML = html.slice(html.indexOf("<main>"), html.indexOf("<script>"))
  const emitted: Array<{ dedupe_key: string; payload: { subject: string } }> = []
  let skipped = false
  const post = vi.spyOn(window, "postMessage").mockImplementation((value: unknown) => {
    const request = value as { type: string; id: string; method: string; params: Record<string, unknown> }
    if (request.type !== "blade:pack:request") return
    let result: unknown = {}
    if (request.method === "events.emit") {
      emitted.push(request.params as unknown as typeof emitted[number])
      result = { id: "event" }
    } else if (request.method === "events.get") result = { status: skipped ? "skipped" : "delivered", reason: "已达到每日自动处理上限" }
    else if (request.method === "records.list") result = { items: [] }
    else if (request.method === "hook.get") result = { configured: false, url: "https://ba.example/api/hooks/packs/case-desk/events" }
    queueMicrotask(() => window.dispatchEvent(new MessageEvent("message", { source: window, data: { type: "blade:pack:response", id: request.id, result } })))
  })
  try {
    // biome-ignore lint/security/noGlobalEval: Execute the bundled iframe script in this controlled DOM test.
    window.eval(html.match(/<script>([\s\S]*?)<\/script>/)![1])
    window.dispatchEvent(new MessageEvent("message", { source: window, data: { type: "blade:pack:ready" } }))
    await vi.advanceTimersByTimeAsync(0)
    document.getElementById("simulate")!.click()
    await vi.advanceTimersByTimeAsync(24001)
    expect(emitted).toHaveLength(4)
    expect(emitted[0].dedupe_key).toBe(emitted[3].dedupe_key)
    expect(emitted[0].payload.subject).toBe(emitted[2].payload.subject)
    skipped = true
    await vi.advanceTimersByTimeAsync(8000)
    expect(document.getElementById("simulation-status")!.textContent).toContain("已暂停：已达到每日自动处理上限")
    expect(document.getElementById("simulate")!.textContent).toBe("连续模拟")
    const count = emitted.length
    await vi.advanceTimersByTimeAsync(16000)
    expect(emitted).toHaveLength(count)
    skipped = false
    document.getElementById("simulate")!.click()
    await vi.advanceTimersByTimeAsync(0)
    window.dispatchEvent(new Event("pagehide"))
    const closed = emitted.length
    await vi.advanceTimersByTimeAsync(16000)
    expect(emitted).toHaveLength(closed)
  } finally {
    window.dispatchEvent(new Event("pagehide"))
    post.mockRestore()
    vi.useRealTimers()
  }
})

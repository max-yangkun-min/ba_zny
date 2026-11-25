// @vitest-environment jsdom
import { readFileSync } from "node:fs"
import { expect, it, vi } from "vitest"

it("blocks repeated analysis clicks in flight and keeps sample simulation behavior", async () => {
  vi.useFakeTimers()
  const html = readFileSync("../../../ba/internal/pack/testdata/case-desk/ui/board.html", "utf8")
  document.body.innerHTML = html.slice(html.indexOf("<main>"), html.indexOf("<script>"))
  const emitted: Array<{ dedupe_key: string; payload: { subject: string } }> = []
  const analysisRequests: Array<{ id: string; params: Record<string, unknown> }> = []
  const reply = (id: string, result: unknown) => window.dispatchEvent(new MessageEvent("message", { source: window, data: { type: "blade:pack:response", id, result } }))
  let skipped = false
  const post = vi.spyOn(window, "postMessage").mockImplementation((value: unknown) => {
    const request = value as { type: string; id: string; method: string; params: Record<string, unknown> }
    if (request.type !== "blade:pack:request") return
    let result: unknown = {}
    if (request.method === "session.create") {
      analysisRequests.push(request)
      return
    }
    if (request.method === "events.emit") {
      emitted.push(request.params as unknown as typeof emitted[number])
      result = { id: "event" }
    } else if (request.method === "events.get") result = { status: skipped ? "skipped" : "delivered", reason: "已达到每日自动处理上限" }
    else if (request.method === "records.list") result = { items: [{ id: "1234", data: { title: "待梳理案件" } }] }
    else if (request.method === "hook.get") result = { configured: false, url: "https://ba.example/api/hooks/packs/case-desk/events" }
    queueMicrotask(() => reply(request.id, result))
  })
  try {
    // biome-ignore lint/security/noGlobalEval: Execute the bundled iframe script in this controlled DOM test.
    window.eval(html.match(/<script>([\s\S]*?)<\/script>/)![1])
    window.dispatchEvent(new MessageEvent("message", { source: window, data: { type: "blade:pack:ready" } }))
    window.dispatchEvent(new MessageEvent("message", { source: window, data: { type: "blade:pack:records_changed", collection: "cases" } }))
    await vi.advanceTimersByTimeAsync(0)
    const analyzeButton = () => document.querySelector<HTMLButtonElement>("#rows td:last-child button:last-child")!
    analyzeButton().click()
    expect(analyzeButton().disabled).toBe(true)
    expect(analyzeButton().textContent).toBe("正在提交…")
    expect(analysisRequests[0]?.params).not.toHaveProperty("request_id")

    window.dispatchEvent(new MessageEvent("message", { source: window, data: { type: "blade:pack:records_changed", collection: "cases" } }))
    await vi.advanceTimersByTimeAsync(0)
    expect(analyzeButton().disabled).toBe(true)
    analyzeButton().click()
    expect(analysisRequests).toHaveLength(1)

    reply(analysisRequests[0]!.id, { session_id: "s1" })
    await vi.advanceTimersByTimeAsync(0)
    expect(analyzeButton().disabled).toBe(false)
    expect(analyzeButton().textContent).toBe("请助手梳理")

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

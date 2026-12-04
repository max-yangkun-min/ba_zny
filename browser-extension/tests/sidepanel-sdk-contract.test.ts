import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { describe, expect, it } from "vitest"
import { AgentSession, captureClientInputTime, type SessionRuntime } from "../../web/packages/agent-client/src/session/agent-session"
import { runWithControl, setControlPaused, drainControl } from "../src/bg/control.js"
import { sendBrowserCommand } from "../src/sidepanel/extension-chat-adapter"

describe("side-panel standard SDK send mapping", () => {
  it("keeps anonymous sends on their own scoped socket", async () => {
    let sends = 0
    const id = "00112233-4455-4677-8899-aabbccddeeff"
    const ack = await sendBrowserCommand("chat:append", { session_id: id, message: "hello" }, async () => {
      sends += 1
      return { ok: true }
    }, { anonymousSessionId: id })
    expect(sends).toBe(1)
    expect(ack).toEqual({ ok: true })
  })

  it("uses the same complete payload for initial and subsequent messages", async () => {
    const commands: Record<string, unknown>[] = []
    const firstSendOrder: string[] = []
    const previous = (globalThis as Record<string, unknown>).chrome
    ;(globalThis as Record<string, unknown>).chrome = {
      tabs: { query: async () => [{ id: 1, windowId: 10 }] },
      runtime: { sendMessage: async (command: Record<string, unknown>) => {
        commands.push(command)
        firstSendOrder.push("accepted")
        return { success: true, ack: { status: "ok", delivery: { status: "accepted", item_id: "one" } } }
      } },
    }
    const runtime = {
      ensureConnected() {}, emitEvent() {}, onDispose: () => true,
      emitWithAck: async (event: string, payload: Record<string, unknown>) =>
        sendBrowserCommand(event, payload, async () => ({ ok: true, is_running: false })),
    } as unknown as SessionRuntime
    const session = new AgentSession("session-1", runtime, "connected")
    const options = { model: "model", thinkingOverride: false, reasoningLevel: "high", topicAssetRefs: [{ topic_id: "topic", path: "folder/file.txt" }], mode: "executing", queueWhenRunning: true }
    try {
      const source = readFileSync(new URL("../src/sidepanel/SidePanelApp.tsx", import.meta.url), "utf8")
      const callback = source.slice(source.indexOf("  const sendFirstMessage = useCallback("), source.indexOf("\n  const beforeSend =", source.indexOf("  const sendFirstMessage = useCallback(")))
      const context = { groupId: 7, openedAt: "today", activeTabId: 1, tabIds: [1], windowId: 10 }
      const bindings = {
        captureClientInputTime, useCallback: (fn: unknown) => fn, isSendingFirstMessage: false, isEmptyMessageContent: () => false,
        setIsSendingFirstMessage() {}, getCurrentPageContext: async () => ({ tabId: 1, windowId: 10 }),
        currentPage: { tabId: 1 }, getCurrentGroupAssistantContext: async () => context,
        prepareSession: async () => { firstSendOrder.push("prepared"); return "session-1" }, nameTaskGroup: async () => {},
        client: { hub: { connect: async () => { firstSendOrder.push("connected"); return session } } },
        setFirstSession(value: AgentSession) { expect(value).toBe(session) },
        setSessionId(id: string) { expect(id).toBe("session-1"); firstSendOrder.push("revealed") },
        refreshShellState: async () => {}, setNotice() {},
      }
      runtime.onDispose = () => false
      const firstSend = new Function(...Object.keys(bindings), `${stripTypeScriptTypes(callback)}; return sendFirstMessage`)(...Object.values(bindings))
      expect(await firstSend("same input", options)).toBe(true)
      expect(firstSendOrder).toEqual(["prepared", "connected", "accepted", "revealed"])
      expect(await session.send("same input", options)).toMatchObject({ status: "accepted" })
      expect(commands).toHaveLength(2)
      const payloads = commands.map((c) => c.payload as Record<string, unknown>)
      expect(payloads[0].message).toEqual(payloads[1].message)
      for (const key of ["mode", "model", "thinking_override", "reasoning_level", "topic_asset_refs", "queue_when_running"])
        expect((payloads[0].options as Record<string, unknown>)[key]).toEqual((payloads[1].options as Record<string, unknown>)[key])
      expect((payloads[0].options as Record<string, unknown>).received_at).toEqual(expect.any(String))
      expect(payloads[0].options).toMatchObject({ model: options.model, thinking_override: false,
        reasoning_level: options.reasoningLevel, topic_asset_refs: options.topicAssetRefs })
      expect(commands.every((c) => c.type === "sidepanel:command" && c.tabId === 1 && c.windowId === 10)).toBe(true)
    } finally {
      runtime.onDispose = () => true
      session.dispose()
      ;(globalThis as Record<string, unknown>).chrome = previous
    }
  })
})


it("human takeover releases an offline SDK submission without disposing the next input", async () => {
  let enter!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  let calls = 0
  const runtime = { ensureConnected() {}, onDispose: () => true,
    emitWithAck: async (event: string) => {
      if (event === "session:subscribe") return { ok: true, is_running: false }
      expect(event).toBe("chat:append")
      if (++calls === 1) { enter(); return new Promise(() => {}) }
      return { status: "ok", delivery: {status:"accepted", item_id:"next"} }
    },
  } as unknown as SessionRuntime
  const session = new AgentSession("controlled", runtime, "connected")
  const original = { content: "original input", options: {requestId:"original-request"} }
  const saved = JSON.stringify(original)
  const pending = runWithControl(77, (signal: AbortSignal) => session.send(original.content, {...original.options,signal}))
  const stopped = expect(pending).rejects.toThrow("人工接管")
  await entered
  setControlPaused([77],true)
  await stopped
  await drainControl([77])
  expect(JSON.stringify(original)).toBe(saved)
  setControlPaused([77],false)
  expect(await runWithControl(77, (signal: AbortSignal) => session.send("next",{requestId:"next-request",signal}))).toMatchObject({status:"accepted"})
  session.dispose()
}, 1500)

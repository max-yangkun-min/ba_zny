import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { describe, expect, it } from "vitest"
import { AgentSession, type SessionRuntime } from "../../web/packages/agent-client/src/session/agent-session"
import { sendBrowserCommand } from "../src/sidepanel/extension-chat-adapter"

describe("side-panel standard SDK send mapping", () => {
  it("keeps anonymous sends on their own scoped socket", async () => {
    let sends = 0
    const id = "00112233-4455-4677-8899-aabbccddeeff"
    const ack = await sendBrowserCommand("chat:send", { session_id: id, message: "hello" }, async () => {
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
        return { success: true, ack: { status: "accepted" } }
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
      // Execute the real host callback, not a copy of its options mapping.
      const source = readFileSync(new URL("../src/sidepanel/SidePanelApp.tsx", import.meta.url), "utf8")
      const callback = source.slice(source.indexOf("  const sendFirstMessage = useCallback("), source.indexOf("\n  const beforeSend =", source.indexOf("  const sendFirstMessage = useCallback(")))
      const context = { groupId: 7, openedAt: "today", activeTabId: 1, tabIds: [1], windowId: 10 }
      const bindings = {
        useCallback: (fn: unknown) => fn, isSendingFirstMessage: false, isEmptyMessageContent: () => false,
        setIsSendingFirstMessage() {}, getCurrentPageContext: async () => ({ tabId: 1, windowId: 10 }),
        currentPage: { tabId: 1 }, getCurrentGroupAssistantContext: async () => context,
        prepareSession: async () => { firstSendOrder.push("prepared"); return "session-1" }, nameTaskGroup: async () => {},
        client: { hub: { connect: async () => { firstSendOrder.push("connected"); return session } } },
        setSessionId(id: string) { expect(id).toBe("session-1"); firstSendOrder.push("revealed") },
        refreshShellState: async () => {}, setNotice() {},
      }
      // Keep this observer alive to test the subsequent send on the same SDK instance.
      runtime.onDispose = () => false
      const firstSend = new Function(...Object.keys(bindings), `${stripTypeScriptTypes(callback)}; return sendFirstMessage`)(...Object.values(bindings))
      expect(await firstSend("same input", options)).toBe(true)
      expect(firstSendOrder).toEqual(["prepared", "connected", "accepted", "revealed"])
      expect(await session.send("same input", options)).toBe(true)
      expect(commands).toHaveLength(2)
      const payloads = commands.map((c) => c.payload as Record<string, unknown>)
      for (const key of ["message", "model", "thinking_override", "reasoning_level", "topic_asset_refs"])
        expect(payloads[0][key]).toEqual(payloads[1][key])
      expect(payloads[0]).toMatchObject({ model: options.model, thinking_override: false,
        reasoning_level: options.reasoningLevel, topic_asset_refs: options.topicAssetRefs })
      expect(commands.every((c) => c.type === "sidepanel:command" && c.tabId === 1 && c.windowId === 10)).toBe(true)
    } finally {
      runtime.onDispose = () => true
      session.dispose()
      ;(globalThis as Record<string, unknown>).chrome = previous
    }
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useUiBridgeStore } from "../../../src/react/lib/../stores/ui-bridge-store"
import {
  attachHostBridgeListener,
  postToParent,
  type BladeBridgeEnvelope,
} from "../../../src/react/lib/./parent-bridge"

type MessageListener = (event: MessageEvent) => void

class FakeWindow {
  parent: { postMessage: (message: unknown, targetOrigin: string) => void } | FakeWindow = this
  private readonly listeners = new Set<MessageListener>()

  addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
    if (type !== "message") {
      return
    }

    if (typeof listener === "function") {
      this.listeners.add(listener as MessageListener)
    }
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject) {
    if (type !== "message" || typeof listener !== "function") {
      return
    }

    this.listeners.delete(listener as MessageListener)
  }

  dispatchMessage(data: unknown) {
    const event = { data } as MessageEvent
    for (const listener of this.listeners) {
      listener(event)
    }
  }
}

function resetUiBridgeStore() {
  useUiBridgeStore.setState({
    pendingContexts: {},
    draftAppends: {},
    sendRequests: {},
  })
}

function buildEnvelope(
  action: string,
  payload?: unknown,
): BladeBridgeEnvelope {
  return {
    __bladeBridge: true,
    direction: "host-to-agent",
    action,
    payload,
  }
}

describe("parent bridge", () => {
  let originalWindow: typeof globalThis.window | undefined

  beforeEach(() => {
    originalWindow = globalThis.window
    resetUiBridgeStore()
  })

  afterEach(() => {
    resetUiBridgeStore()
    vi.restoreAllMocks()

    if (originalWindow === undefined) {
      Reflect.deleteProperty(globalThis, "window")
      return
    }

    globalThis.window = originalWindow
  })

  it("does not call postMessage when window.parent equals window", () => {
    const fakeWindow = new FakeWindow()
    const postMessage = vi.fn()
    fakeWindow.parent = Object.assign(fakeWindow, { postMessage })
    globalThis.window = fakeWindow as unknown as typeof window

    postToParent(buildEnvelope("map.highlight", { ids: ["hz"] }))

    expect(postMessage).not.toHaveBeenCalled()
  })

  it("swallows postMessage errors", () => {
    const fakeWindow = new FakeWindow()
    fakeWindow.parent = {
      postMessage: () => {
        throw new Error("boom")
      },
    }
    globalThis.window = fakeWindow as unknown as typeof window
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {})

    expect(() => postToParent(buildEnvelope("map.highlight"))).not.toThrow()
    expect(debugSpy).toHaveBeenCalledTimes(1)
  })

  it("recognizes both __bladeBridge and __resourceBridge messages", () => {
    const fakeWindow = new FakeWindow()
    globalThis.window = fakeWindow as unknown as typeof window

    const detach = attachHostBridgeListener(() => ({
      sessionId: "session-1",
      activeSessionId: "session-1",
      isStreaming: false,
    }))

    fakeWindow.dispatchMessage(
      buildEnvelope("addContext", {
        label: "地图选区",
        content: "杭州, 宁波",
      }),
    )
    fakeWindow.dispatchMessage({
      __resourceBridge: true,
      action: "appendInput",
      payload: {
        text: "请高亮这些城市",
      },
    })

    const state = useUiBridgeStore.getState()
    expect(state.pendingContexts["session-1"]).toHaveLength(1)
    expect(state.pendingContexts["session-1"]?.[0]).toMatchObject({
      label: "地图选区",
      content: "杭州, 宁波",
    })
    expect(state.draftAppends["session-1"]).toHaveLength(1)
    expect(state.draftAppends["session-1"]?.[0]).toMatchObject({
      text: "请高亮这些城市",
    })

    detach()
  })

  it("silently ignores actions outside the whitelist", () => {
    const fakeWindow = new FakeWindow()
    globalThis.window = fakeWindow as unknown as typeof window

    const detach = attachHostBridgeListener(() => ({
      sessionId: "session-1",
      activeSessionId: "session-1",
      isStreaming: false,
    }))

    fakeWindow.dispatchMessage(
      buildEnvelope("map.highlight", {
        cityIds: ["hz"],
      }),
    )

    const state = useUiBridgeStore.getState()
    expect(state.pendingContexts["session-1"]).toBeUndefined()
    expect(state.draftAppends["session-1"]).toBeUndefined()
    expect(state.sendRequests["session-1"]).toBeUndefined()

    detach()
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { connectEmbedded } from "../src/commands/embedded"
import type { CommandEnvelope } from "../src/commands/protocol"

/**
 * connectEmbedded 依赖浏览器 window（message 事件 + iframe postMessage）。
 * 仓库惯例（见 agent-kit tests/react/lib/parent-bridge.test.ts）是在 node
 * 环境下用最小 window stub 模拟，避免引入 jsdom 依赖；这样还能自由伪造
 * event.origin / event.source 来覆盖跨源过滤逻辑。
 */

type MessageListener = (event: { origin: string; source: unknown; data: unknown }) => void

let messageListeners: Set<MessageListener>

function postToHost(message: { origin: string; source?: unknown; data: unknown }) {
  for (const listener of [...messageListeners]) {
    listener({ source: undefined, ...message })
  }
}

function makeIframe() {
  const contentWindow = { postMessage: vi.fn() }
  return {
    iframe: { contentWindow } as unknown as HTMLIFrameElement,
    contentWindow,
  }
}

function makeEnvelope(overrides: Partial<CommandEnvelope> = {}): CommandEnvelope {
  return {
    __bladeBridge: true,
    direction: "agent-to-host",
    action: "map.highlight",
    payload: { poi: 1 },
    meta: { sessionId: "s1", toolCallId: "tc1", timestamp: 1 },
    ...overrides,
  }
}

const ORIGIN = "https://blade.example.com"

describe("connectEmbedded", () => {
  beforeEach(() => {
    messageListeners = new Set()
    ;(globalThis as { window?: unknown }).window = {
      addEventListener: (type: string, fn: MessageListener) => {
        if (type === "message") messageListeners.add(fn)
      },
      removeEventListener: (_type: string, fn: MessageListener) => {
        messageListeners.delete(fn)
      },
    }
  })

  afterEach(() => {
    Reflect.deleteProperty(globalThis, "window")
    vi.restoreAllMocks()
  })

  it("缺少 allowedOrigins 时抛错", () => {
    expect(() => connectEmbedded({ allowedOrigins: [] })).toThrow(/allowedOrigins/)
  })

  it("window 不存在时抛错", () => {
    Reflect.deleteProperty(globalThis, "window")
    expect(() => connectEmbedded({ allowedOrigins: [ORIGIN] })).toThrow(/浏览器/)
  })

  it("来自允许 origin 的指令被分发", () => {
    const embedded = connectEmbedded({ allowedOrigins: [ORIGIN] })
    const handler = vi.fn()
    embedded.onCommand("map.highlight", handler)

    postToHost({ origin: ORIGIN, data: makeEnvelope() })

    expect(handler).toHaveBeenCalledTimes(1)
    expect(handler).toHaveBeenCalledWith({ poi: 1 }, { toolCallId: "tc1" })
    embedded.dispose()
  })

  it("非白名单 origin 的消息被丢弃", () => {
    const embedded = connectEmbedded({ allowedOrigins: [ORIGIN] })
    const handler = vi.fn()
    embedded.onCommand("map.highlight", handler)

    postToHost({ origin: "https://evil.example.com", data: makeEnvelope() })

    expect(handler).not.toHaveBeenCalled()
    embedded.dispose()
  })

  it("绑定 iframe 时只接受来自该 iframe contentWindow 的消息", () => {
    const { iframe, contentWindow } = makeIframe()
    const embedded = connectEmbedded({ iframe, allowedOrigins: [ORIGIN] })
    const handler = vi.fn()
    embedded.onCommand("map.highlight", handler)

    // origin 正确但 source 是别的窗口 → 丢弃
    postToHost({ origin: ORIGIN, source: { other: true }, data: makeEnvelope() })
    expect(handler).not.toHaveBeenCalled()

    // source 匹配 → 分发
    postToHost({ origin: ORIGIN, source: contentWindow, data: makeEnvelope() })
    expect(handler).toHaveBeenCalledTimes(1)
    embedded.dispose()
  })

  it("非 CommandEnvelope 数据被忽略", () => {
    const embedded = connectEmbedded({ allowedOrigins: [ORIGIN] })
    const handler = vi.fn()
    embedded.onCommand("map.highlight", handler)

    postToHost({ origin: ORIGIN, data: { hello: "world" } })
    postToHost({ origin: ORIGIN, data: makeEnvelope({ direction: "host-to-agent" as never }) })
    postToHost({ origin: ORIGIN, data: null })

    expect(handler).not.toHaveBeenCalled()
    embedded.dispose()
  })

  it("注册前到达的指令被缓冲，onCommand 时补投", () => {
    const embedded = connectEmbedded({ allowedOrigins: [ORIGIN] })
    postToHost({ origin: ORIGIN, data: makeEnvelope({ payload: { seq: 1 } }) })
    postToHost({ origin: ORIGIN, data: makeEnvelope({ payload: { seq: 2 } }) })

    const handler = vi.fn()
    embedded.onCommand("map.highlight", handler)
    expect(handler.mock.calls.map(([payload]) => payload)).toEqual([{ seq: 1 }, { seq: 2 }])
    embedded.dispose()
  })

  it("attach / insertText / send 用第一个 allowedOrigin 向 iframe postMessage", () => {
    const { iframe, contentWindow } = makeIframe()
    const embedded = connectEmbedded({
      iframe,
      allowedOrigins: [ORIGIN, "https://backup.example.com"],
    })

    embedded.attach("选中的点位", { id: 9 })
    embedded.insertText("补充一句")
    embedded.send("直接发送")

    expect(contentWindow.postMessage).toHaveBeenCalledTimes(3)
    expect(contentWindow.postMessage).toHaveBeenNthCalledWith(
      1,
      {
        __bladeBridge: true,
        direction: "host-to-agent",
        action: "addContext",
        payload: { label: "选中的点位", content: JSON.stringify({ id: 9 }, null, 2) },
      },
      ORIGIN,
    )
    expect(contentWindow.postMessage).toHaveBeenNthCalledWith(
      2,
      {
        __bladeBridge: true,
        direction: "host-to-agent",
        action: "appendInput",
        payload: { text: "补充一句" },
      },
      ORIGIN,
    )
    expect(contentWindow.postMessage).toHaveBeenNthCalledWith(
      3,
      {
        __bladeBridge: true,
        direction: "host-to-agent",
        action: "sendMessage",
        payload: { text: "直接发送" },
      },
      ORIGIN,
    )
    embedded.dispose()
  })

  it("未绑定 iframe 时 send 只告警不抛错", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const embedded = connectEmbedded({ allowedOrigins: [ORIGIN] })
    expect(() => embedded.send("hi")).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)
    embedded.dispose()
  })

  it("dispose 后停止监听 message", () => {
    const embedded = connectEmbedded({ allowedOrigins: [ORIGIN] })
    const handler = vi.fn()
    embedded.onCommand("map.highlight", handler)
    embedded.dispose()
    expect(messageListeners.size).toBe(0)

    postToHost({ origin: ORIGIN, data: makeEnvelope() })
    expect(handler).not.toHaveBeenCalled()
  })
})

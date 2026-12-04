// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { PhoneMirror } from "./PhoneMirror"

vi.mock("@/agent/api/client", () => ({
  getClient: () => ({
    phones: { listForSession: async () => ({ phones: [{ id: "phone", enabled: true, online: true }] }) },
  }),
  getAuthedUrl: (path: string) => `http://localhost${path}`,
}))

it("MSE 积压裁切后仍先写入初始化段，再按顺序写入保留的媒体段", async () => {
  const sourceBuffer = Object.assign(new EventTarget(), {
    updating: false,
    appendBuffer: vi.fn((_buffer: ArrayBuffer) => { sourceBuffer.updating = true }),
  })
  let mediaSource!: MockMediaSource
  let socket!: MockSocket
  class MockMediaSource extends EventTarget {
    readyState = "closed"
    addSourceBuffer = vi.fn(() => sourceBuffer)
    removeSourceBuffer = vi.fn()

    constructor() {
      super()
      mediaSource = this
    }
  }
  class MockSocket {
    onmessage = (_event: { data: ArrayBuffer }) => {}
    close = vi.fn()

    constructor() {
      socket = this
    }
  }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal("VideoDecoder", undefined)
  vi.stubGlobal("WebSocket", MockSocket)
  vi.stubGlobal("MediaSource", MockMediaSource)
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL() { return "blob:phone-mirror" }
    static revokeObjectURL() {}
  })
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue()
  const root = createRoot(document.createElement("div"))
  try {
    await act(async () => { root.render(<PhoneMirror sessionId="session" />) })
    const codec = new TextEncoder().encode("avc1.640028")
    const init = Uint8Array.of(2, 0, 0, 0, 0, 0, 0, 0, codec.length, ...codec, 0xff)
    socket.onmessage({ data: init.buffer })
    for (let index = 0; index < 130; index += 1) {
      const segment = Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, index)
      socket.onmessage({ data: segment.buffer })
    }
    expect(sourceBuffer.appendBuffer).not.toHaveBeenCalled()

    mediaSource.readyState = "open"
    mediaSource.dispatchEvent(new Event("sourceopen"))
    expect(mediaSource.addSourceBuffer).toHaveBeenCalledWith('video/mp4; codecs="avc1.640028"')
    expect(sourceBuffer.appendBuffer).toHaveBeenCalledExactlyOnceWith(Uint8Array.of(0xff).buffer)

    for (let index = 81; index < 130; index += 1) {
      sourceBuffer.updating = false
      sourceBuffer.dispatchEvent(new Event("updateend"))
      expect(sourceBuffer.appendBuffer).toHaveBeenLastCalledWith(Uint8Array.of(index).buffer)
    }
    expect(sourceBuffer.appendBuffer).toHaveBeenCalledTimes(50)
  } finally {
    await act(async () => { root.unmount() })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})

// @vitest-environment jsdom

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const socketState = vi.hoisted(() => ({ send: vi.fn() }))

vi.hoisted(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (media: string) => ({
      matches: false,
      media,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  })
})

vi.mock("../api/socket", () => ({
  getSocket: () => ({ send: socketState.send }),
}))

import { useChat } from "./use-chat"

/** 输入框提交的入口签名；只关心本文件要断言的两个参数。 */
type SendFn = (
  msg: string,
  mode?: string,
  askuserAnswer?: Record<string, unknown>,
  options?: { model?: string; queueWhenRunning?: boolean },
) => Promise<boolean>

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  socketState.send.mockReset()
  socketState.send.mockResolvedValue(true)
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function renderSend(): SendFn {
  const holder: { send: SendFn | null } = { send: null }
  function Harness() {
    holder.send = useChat("session-opt-in").send
    return null
  }
  act(() => root.render(<Harness />))
  if (!holder.send) throw new Error("hook 未渲染")
  return holder.send
}

describe("useChat 提交的排队声明", () => {
  it("默认不声明 queueWhenRunning：没有队列面板的宿主不该把消息排进看不见的队列", async () => {
    const send = renderSend()

    await act(async () => {
      await send("普通提交")
    })

    expect(socketState.send).toHaveBeenCalledTimes(1)
    const extras = socketState.send.mock.calls[0]?.[4] as
      | Record<string, unknown>
      | undefined
    expect(extras?.queueWhenRunning).toBeUndefined()
  })

  it("宿主显式声明时才透传 queueWhenRunning", async () => {
    const send = renderSend()

    await act(async () => {
      await send("排队提交", "executing", undefined, {
        model: "m",
        queueWhenRunning: true,
      })
    })

    expect(socketState.send).toHaveBeenCalledWith(
      "session-opt-in",
      "排队提交",
      "executing",
      undefined,
      expect.objectContaining({ model: "m", queueWhenRunning: true }),
    )
  })
})

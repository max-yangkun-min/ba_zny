// @vitest-environment jsdom
//
// AppMirrorViewer 连接状态机测试：mock @novnc/novnc 的 RFB，覆盖 connecting/connected/error
// 三态切换、断线后的指数退避重连、达到 MAX_RECONNECT_ATTEMPTS 后停止重试、unmount 时清理。

import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const agentMocks = vi.hoisted(() => ({ apiFetchResponse: vi.fn() }))

type Listener = (event: { detail: Record<string, unknown> }) => void

class FakeRFB {
  static instances: FakeRFB[] = []
  target: unknown
  url: string
  viewOnly = false
  scaleViewport = false
  clipViewport = false
  resizeSession = false
  disconnect = vi.fn()
  private listeners: Record<string, Listener[]> = {}

  constructor(target: unknown, url: string) {
    this.target = target
    this.url = url
    FakeRFB.instances.push(this)
  }

  addEventListener(event: string, handler: Listener) {
    if (!this.listeners[event]) this.listeners[event] = []
    this.listeners[event].push(handler)
  }

  emit(event: string, detail: Record<string, unknown> = {}) {
    for (const handler of this.listeners[event] ?? []) handler({ detail })
  }
}

vi.mock("@novnc/novnc", () => ({ default: FakeRFB }))
vi.mock("@/agent", () => ({
  getAuthedUrl: vi.fn((path: string) => `http://localhost${path}?token=t`),
  apiFetchResponse: agentMocks.apiFetchResponse,
}))

const { AppMirrorViewer } = await import("./AppMirrorViewer")

let container: HTMLDivElement
let root: Root

async function renderViewer(sessionId = "session-1", standalone = false) {
  await act(async () => {
    root.render(<AppMirrorViewer sessionId={sessionId} standalone={standalone} />)
  })
}

function latestRFB(): FakeRFB {
  const instance = FakeRFB.instances.at(-1)
  if (!instance) throw new Error("no RFB instance created yet")
  return instance
}

function text() {
  return container.textContent ?? ""
}

// 现在 DOM 里常驻一个"新窗口打开"按钮（standalone=false 时），不能再用
// container.querySelector("button") 选第一个了——精确按文案找目标按钮。
function findButton(label: string): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll("button")).find((b) => b.textContent === label)
}

function reconnectButton(): HTMLButtonElement | undefined {
  return findButton("重新连接")
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  FakeRFB.instances = []
  agentMocks.apiFetchResponse.mockReset()
  agentMocks.apiFetchResponse.mockResolvedValue(new Response("", { status: 500 }))
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  act(() => root.unmount())
  container.remove()
})

describe("AppMirrorViewer 连接状态", () => {
  it("初始渲染是 connecting 态", async () => {
    await renderViewer()
    expect(text()).toContain("正在连接电脑镜像")
  })

  it("RFB 触发 connect 后切到已连接态，connecting 提示消失", async () => {
    await renderViewer()
    act(() => latestRFB().emit("connect"))
    expect(text()).not.toContain("正在连接电脑镜像")
  })

  it("非正常断开（clean=false）后按指数退避安排重连", async () => {
    await renderViewer()
    const first = latestRFB()
    act(() => first.emit("disconnect", { clean: false }))

    // 第一次重连延迟 1000 * 2^1 = 2000ms（reconnectAttempts 在 scheduleReconnect 里先 +1）
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1999)
    })
    expect(FakeRFB.instances.length).toBe(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(FakeRFB.instances.length).toBe(2)
  })

  it("正常断开（clean=true）不安排重连，直接进入需要手动重连的终态并展示按钮", async () => {
    // clean disconnect（appmirrord 空闲超时回收目标、代理主动关闭 WS 等）跟
    // "重试 8 次耗尽"是同一种终态：第一版实现只给了一段死文字、没有按钮，
    // 真实复现过用户卡在这个状态出不来——不能只是"不安排自动重连"，还必须
    // 给一条手动恢复的路。
    await renderViewer()
    act(() => latestRFB().emit("disconnect", { clean: true }))

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000)
    })
    expect(FakeRFB.instances.length).toBe(1)
    expect(text()).toContain("目标应用可能长时间未使用已被自动回收")
    const button = reconnectButton()
    expect(button).not.toBeUndefined()
  })

  it("安全协商失败同样进入需要手动重连的终态并展示按钮", async () => {
    await renderViewer()
    act(() => latestRFB().emit("securityfailure", { reason: "token 已过期" }))

    expect(text()).toContain("token 已过期")
    expect(reconnectButton()).not.toBeUndefined()
  })

  it("安全协商失败紧接着触发的 unclean disconnect 不应该再安排重连，也不能覆盖掉具体的安全失败原因", async () => {
    // 真实的 noVNC 行为（Codex review 指出，已用真实 @novnc/novnc 源码核实）：
    // securityfailure 派发之后，内部会立刻调用 _fail()，_fail() 又会紧接着
    // 派发一次 clean=false 的 disconnect——这不是一次独立的意外断线，只是
    // securityfailure 的必然后续。这里手工按真实顺序连续 emit 两个事件，模拟
    // 真实 noVNC 会发生的情况（FakeRFB 本身不会自动帮我们串联这两个事件）。
    await renderViewer()
    act(() => {
      latestRFB().emit("securityfailure", { reason: "token 已过期" })
      latestRFB().emit("disconnect", { clean: false })
    })

    // 不应该安排任何重连——即使等满最长的退避延迟，也不应该有新实例。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    expect(FakeRFB.instances.length).toBe(1)

    // 具体的安全失败原因应该一直留着，不能被 scheduleReconnect 耗尽时的
    // 通用文案覆盖掉。
    expect(text()).toContain("token 已过期")
    expect(text()).not.toContain("目标应用可能长时间未使用已被自动回收")
    expect(reconnectButton()).not.toBeUndefined()
  })

  it("连续非正常断开达到上限后停止重试，给出明确错误文案", async () => {
    await renderViewer()

    for (let attempt = 0; attempt < 8; attempt += 1) {
      act(() => latestRFB().emit("disconnect", { clean: false }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000)
      })
    }

    // 8 次重连已耗尽（初始 1 个 + 8 次重连 = 9 个实例），达到上限后不再新建。
    expect(FakeRFB.instances.length).toBe(9)
    const countAfterLimit = FakeRFB.instances.length
    act(() => latestRFB().emit("disconnect", { clean: false }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    expect(FakeRFB.instances.length).toBe(countAfterLimit)
    expect(text()).toContain("电脑镜像未连接")
    expect(text()).toContain("目标应用可能长时间未使用已被自动回收")
  })

  it("后端仍在恢复时保留指数退避，但不耗尽有限重连次数", async () => {
    agentMocks.apiFetchResponse.mockResolvedValue(
      new Response("", {
        status: 503,
        headers: { "X-Blade-Appmirrord-Recovery": "in-progress" },
      }),
    )
    await renderViewer()

    for (let attempt = 0; attempt < 10; attempt += 1) {
      act(() => latestRFB().emit("disconnect", { clean: false }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000)
      })
    }

    expect(FakeRFB.instances.length).toBe(11)
    expect(text()).not.toContain("电脑镜像未连接")
    expect(agentMocks.apiFetchResponse).toHaveBeenCalledWith(
      "/api/sessions/session-1/app-mirror/health",
      { expectOk: false, signal: expect.anything() },
    )
  })

  it("普通 503 仍会耗尽有限重连次数", async () => {
    agentMocks.apiFetchResponse.mockResolvedValue(new Response("", { status: 503 }))
    await renderViewer()

    for (let attempt = 0; attempt < 9; attempt += 1) {
      act(() => latestRFB().emit("disconnect", { clean: false }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000)
      })
    }

    expect(FakeRFB.instances.length).toBe(9)
    expect(text()).toContain("电脑镜像未连接")
  })

  it("健康探测无响应时超时并继续有限重连", async () => {
    agentMocks.apiFetchResponse.mockImplementation(
      (_path: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted")))
        }),
    )
    await renderViewer()

    act(() => latestRFB().emit("disconnect", { clean: false }))
    await act(async () => {
      // 健康探测 20 秒超时，随后按第一次失败的 2 秒退避重新连接。
      await vi.advanceTimersByTimeAsync(22_100)
    })

    expect(FakeRFB.instances.length).toBe(2)
  })

  it("重试耗尽后展示重新连接按钮，点击后重置计数并重新发起连接", async () => {
    await renderViewer()

    for (let attempt = 0; attempt < 8; attempt += 1) {
      act(() => latestRFB().emit("disconnect", { clean: false }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000)
      })
    }
    // 第 9 次断开才真正撞上 reconnectAttempts >= MAX_RECONNECT_ATTEMPTS 的判断
    // （前 8 次循环里判断到的都是"加一之前"的值，最后一次循环结束后计数才到 8）。
    act(() => latestRFB().emit("disconnect", { clean: false }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    const countAfterLimit = FakeRFB.instances.length

    const button = reconnectButton()
    expect(button).not.toBeUndefined()

    await act(async () => {
      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    })

    // 点击后立刻重新发起一次连接（不需要等退避延迟），且错误文案/重连按钮消失
    // （"新窗口打开"按钮不受这个状态影响，始终常驻，不在这条断言范围内）。
    expect(FakeRFB.instances.length).toBe(countAfterLimit + 1)
    expect(text()).not.toContain("电脑镜像未连接")
    expect(reconnectButton()).toBeUndefined()

    // 重置后重新走满 8 次重试（+ 撞上限的第 9 次），验证计数确实清零而不是接着累加。
    for (let attempt = 0; attempt < 8; attempt += 1) {
      act(() => latestRFB().emit("disconnect", { clean: false }))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000)
      })
    }
    act(() => latestRFB().emit("disconnect", { clean: false }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    expect(text()).toContain("目标应用可能长时间未使用已被自动回收")
  })

  it("默认展示「新窗口打开」按钮，点击后打开 /app-mirror/:sessionId 独立页面", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null)
    try {
      await renderViewer("session-open-test")
      const button = findButton("新窗口打开")
      expect(button).not.toBeUndefined()

      button?.dispatchEvent(new MouseEvent("click", { bubbles: true }))

      // 不带 noopener/noreferrer：需要拿到返回的 window 引用登记进
      // popup-registry，否则自动跳转逻辑无从判断弹窗是否还开着。
      expect(openSpy).toHaveBeenCalledWith("/app-mirror/session-open-test", "_blank")
    } finally {
      openSpy.mockRestore()
    }
  })

  it("standalone=true（已经在独立页面里）时不展示「新窗口打开」按钮，避免自我循环", async () => {
    await renderViewer("session-1", true)
    expect(findButton("新窗口打开")).toBeUndefined()
  })

  it("unmount 时清理定时器并断开连接，不再尝试重连", async () => {
    await renderViewer()
    const first = latestRFB()
    act(() => first.emit("disconnect", { clean: false }))

    act(() => root.unmount())
    expect(first.disconnect).toHaveBeenCalled()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    expect(FakeRFB.instances.length).toBe(1)
  })
})

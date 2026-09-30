// @vitest-environment jsdom
//
// 覆盖 docs/specs/260721-generic-gui-app-mirror/design-wp2-wp3.md 第 7 节要求的用例：
// 历史消息（非流式，即一次性整段灌入，模拟 REST 加载）里含 computer launch
// 工具调用时，"电脑镜像"标签页应该出现——跟事件流式到达时走的是同一份判定
// （isAgentComputerToolCall），覆盖"流式与历史必须产生相同结果"这条硬约束。

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { TurnProjection } from "@/agent/schemas/projection"
import { BladeApiError, BladeClient } from "@blade-hq/agent-client"
import { BladeProvider } from "@blade-hq/agent-react"
import { registerAppMirrorPopup } from "@/components/app-mirror/popup-registry"

// 这个 jsdom 版本给的 localStorage 只有壳、没有可用方法，ui-store 在模块顶层就要读它/
// 订阅 matchMedia，所以先铺一个最小实现，再动态 import 被测/被 mock 的模块——静态
// import 会被提升到打桩之前（同 right-panel-tab.test.ts 的既有做法）。
const localStorageMemory = new Map<string, string>()
// 文件页签里的分栏（@blade-hq/ui 的 Resizable）靠 ResizeObserver 量尺寸，jsdom 没有它。
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
)
vi.stubGlobal("matchMedia", () => ({
  matches: false,
  addEventListener: () => {},
  removeEventListener: () => {},
}))
vi.stubGlobal("localStorage", {
  getItem: (key: string) => localStorageMemory.get(key) ?? null,
  setItem: (key: string, value: string) => {
    localStorageMemory.set(key, value)
  },
  removeItem: (key: string) => {
    localStorageMemory.delete(key)
  },
  clear: () => {
    localStorageMemory.clear()
  },
})

vi.mock("@/agent", async () => {
  const sessionStore = await import("@/agent/stores/session-store")
  const uiStore = await import("@/agent/stores/ui-store")
  const runtime = await import("@/agent/runtime")
  return {
    useSessionState: runtime.useSessionState,
    useSessionDetail: runtime.useSessionDetail,
    sendSessionMessage: vi.fn(),
    useSessionStore: sessionStore.useSessionStore,
    useUiStore: uiStore.useUiStore,
    readStoredRightTab: uiStore.readStoredRightTab,
    rememberRightTab: uiStore.rememberRightTab,
    apiFetch: vi.fn().mockRejectedValue(new Error("not mocked in RightPanel.test.tsx")),
    buildMessageContent: vi.fn((text: string) => text),
    getSocket: vi.fn(() => ({
      subscribeAgentBoardProject: vi.fn(),
      unsubscribeAgentBoardProject: vi.fn(),
      onAgentBoardTaskChanged: vi.fn(() => () => {}),
      onAgentBoardFileOp: vi.fn(() => () => {}),
    })),
    useCheckSkillFile: vi.fn(() => ({ exists: false, refetch: vi.fn() })),
    useSkills: vi.fn(() => ({ data: [] })),
  }
})

// 自动跳转测试会真的把 activeRightTab 切到 "app-mirror"，触发 RightPanel 懒加载
// 挂载真正的 AppMirrorViewer——它内部会去 new RFB(...) 尝试建 WebSocket 连接，
// 这个测试文件只关心 RightPanel 自己的标签判定逻辑，不需要陪它一起跑连接流程，
// 打个空组件桩即可。
vi.mock("../app-mirror/AppMirrorViewer", () => ({
  AppMirrorViewer: () => null,
}))
vi.mock("../browser/BrowserMirror", () => ({
  BrowserMirror: ({ sessionId }: { sessionId: string }) => <div data-testid="browser-mirror">{sessionId}</div>,
}))

const { AgentSession } = await import("@blade-hq/agent-client")
const { sessionRegistry } = await import("@/agent/runtime/session-registry")
const { useSessionStore } = await import("@/agent/stores/session-store")
const { useUiStore, rememberRightTab } = await import("@/agent/stores/ui-store")
const { apiFetch } = await import("@/agent")
const {
  RightPanel,
  appMirrorRunningGraceBaseline,
  appMirrorRunningPollInterval,
} = await import("./RightPanel")

const APP_MIRROR_LABEL = "电脑镜像"

let container: HTMLDivElement
let root: Root
let queryClient: QueryClient
// Match the application root provider. These panel tests use sessions without topics.
const bladeClient = new BladeClient({
  baseUrl: "https://blade.test",
  token: "test-token",
  fetchImpl: async (input) => Response.json(String(input).endsWith("/api/chat-groups") ? [] : { runtime_type: "sandbox", chat_group_id: null }),
})

// 会话运行状态来自 AgentSession：用只读的静态会话灌历史与流式标记（不连 socket、不发请求）。
const seededTurns = new Map<string, TurnProjection[]>()
const seededStreaming = new Map<string, boolean>()

function registerSeededSession(sessionId: string) {
  sessionRegistry.registerStatic(
    sessionId,
    AgentSession.fromTurns(sessionId, seededTurns.get(sessionId) ?? [], {
      isStreaming: seededStreaming.get(sessionId) ?? false,
    }),
  )
}

function setTurns(sessionId: string, turns: TurnProjection[]) {
  seededTurns.set(sessionId, turns)
  registerSeededSession(sessionId)
}

function setStreaming(sessionId: string, isStreaming: boolean) {
  seededStreaming.set(sessionId, isStreaming)
  registerSeededSession(sessionId)
}

function seedSession(sessionId: string | null) {
  if (useSessionStore.getState().activeSessionId !== sessionId) {
    useUiStore.getState().clearBrowserSelection()
  }
  if (sessionId && !sessionRegistry.isStatic(sessionId)) registerSeededSession(sessionId)
  useSessionStore.setState({ activeSessionId: sessionId })
}

function seedMessagesWithToolCommands(sessionId: string, commands: string[]) {
  const turn: TurnProjection = {
    id: "turn-1",
    sequence: 1,
    turn_id: "turn-1",
    loop_id: "root",
    role: "assistant",
    status: "completed",
    blocks: [],
    tool_calls: commands.map((command, index) => ({
      id: `call-${index}`,
      tool_name: "Bash",
      display_name: "运行命令",
      arguments: JSON.stringify({ command }),
      status: "done",
    })),
  }
  setTurns(sessionId, [turn])
}

async function renderPanel(workspace = false, workspaceInitialTab: string | null = workspace ? "files" : null) {
  const content = (
    <QueryClientProvider client={queryClient}>
      <BladeProvider client={bladeClient}>
      <RightPanel
        workspaceMode={workspace}
        workspaceInitialTab={workspaceInitialTab ?? undefined}
        extraTabs={workspace ? [{ id: "git", label: "版本记录", render: () => null }] : undefined}
      />
      </BladeProvider>
    </QueryClientProvider>
  )
  await act(async () => {
    root.render(content)
    await Promise.resolve()
  })
  await settle()
  await settle()
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

/** 页签是 Radix Tabs：按下鼠标（mousedown）就切换，只派发 click 不会切。 */
function selectTab(tab: HTMLElement | null | undefined) {
  tab?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }))
}

function appMirrorTabButton(): HTMLButtonElement | undefined {
  return Array.from(container.querySelectorAll("button")).find(
    (button) =>
      button.getAttribute("aria-label") === APP_MIRROR_LABEL ||
      button.textContent?.trim() === APP_MIRROR_LABEL,
  )
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  container = document.createElement("div")
  document.body.appendChild(container)
  root = createRoot(container)
  useSessionStore.setState({ activeSessionId: null })
  sessionRegistry.reset()
  seededTurns.clear()
  seededStreaming.clear()
  useUiStore.setState({ activeRightTab: "preview", browserSelectedSessionId: null, rightPanelUnreadTabs: [] })
  localStorageMemory.clear()
  vi.mocked(apiFetch).mockReset()
  vi.mocked(apiFetch).mockRejectedValue(new Error("not mocked in RightPanel.test.tsx"))
})

describe("浏览器镜像按需连接", () => {
  it("旧会话的浏览器选择和跨刷新记忆不会在新会话挂载镜像", async () => {
    rememberRightTab("browser")
    seedSession("session-a")
    vi.mocked(apiFetch).mockImplementation(async (path: unknown) => {
      if (typeof path === "string" && path.includes("/browser/health")) return { data: { alive: false } }
      throw new Error("not mocked in RightPanel.test.tsx")
    })

    await renderPanel()
    expect(container.querySelector('[data-testid="browser-mirror"]')).toBeNull()

    const browserButton = container.querySelector<HTMLButtonElement>('button[aria-label="浏览器"]')
    expect(browserButton).not.toBeNull()
    await act(async () => selectTab(browserButton))
    expect(container.querySelector('[data-testid="browser-mirror"]')?.textContent).toBe("session-a")

    act(() => seedSession("session-b"))
    await renderPanel()
    expect(container.querySelector('[data-testid="browser-mirror"]')).toBeNull()

    act(() => seedSession("session-a"))
    await renderPanel()
    expect(container.querySelector('[data-testid="browser-mirror"]')).toBeNull()

    act(() => useUiStore.getState().setActiveRightTab("browser", "session-a"))
    expect(container.querySelector('[data-testid="browser-mirror"]')?.textContent).toBe("session-a")

    act(() => root.unmount())
    root = createRoot(container)
    await renderPanel()
    expect(container.querySelector('[data-testid="browser-mirror"]')?.textContent).toBe("session-a")
  })

  it("工作区重挂载保留本会话选择，切会话时不重放旧浏览器页签", async () => {
    seedSession("session-a")
    vi.mocked(apiFetch).mockImplementation(async (path: unknown) => {
      if (typeof path === "string" && path.includes("/browser/health")) return { data: { alive: false } }
      throw new Error("not mocked in RightPanel.test.tsx")
    })

    await renderPanel(true, null)
    const browserButton = container.querySelector<HTMLButtonElement>('button[aria-label="浏览器"]')
    expect(browserButton).toBeTruthy()
    await act(async () => selectTab(browserButton))
    expect(container.querySelector('[data-testid="browser-mirror"]')?.textContent).toBe("session-a")

    act(() => root.unmount())
    root = createRoot(container)
    await renderPanel(true, null)
    expect(container.querySelector('[data-testid="browser-mirror"]')?.textContent).toBe("session-a")

    act(() => seedSession("session-b"))
    await renderPanel(true, null)
    expect(container.querySelector('[data-testid="browser-mirror"]')).toBeNull()
  })
})

afterEach(() => {
  act(() => root.unmount())
  queryClient.clear()
  container.remove()
})

describe("RightPanel 电脑镜像标签页出现条件", () => {
  it("历史消息（非流式）里含 computer launch 且真的启动成功时，标签页应该出现", async () => {
    // 判定唯一认输出里的成功标记（见 agent-computer-command.ts），不能只用
    // seedMessagesWithToolCommands 那个不带 result 的通用 fixture——那个会
    // 被判成"没有成功标记"从而不出现，这里要构造真实的成功输出。
    const sessionId = "session-app-mirror-history"
    seedSession(sessionId)
    const turn: TurnProjection = {
      id: "turn-1",
      sequence: 1,
      turn_id: "turn-1",
      loop_id: "root",
      role: "assistant",
      status: "completed",
      blocks: [],
      tool_calls: [
        {
          id: "call-0",
          tool_name: "Bash",
          display_name: "运行命令",
          arguments: JSON.stringify({ command: "computer launch --exec /opt/apps/foo/bin/foo" }),
          status: "done",
          result: JSON.stringify({
            exit_code: 0,
            output: "已启动 /opt/apps/foo/bin/foo（display=:99, 1920x1080）。用 screenshot 确认画面。",
          }),
        },
      ],
    }
    setTurns(sessionId, [turn])

    await renderPanel()

    expect(appMirrorTabButton()).toBeTruthy()
  })

  it("历史消息里 computer launch 已经失败（result.exit_code 非零）时，标签页不应该出现", async () => {
    // 真实存在的坑（Codex review 指出，跟 event-bridge.test.ts 同款场景）：
    // 可执行文件缺失、不可执行、启动后随即退出这些 appmirrord 侧的失败，
    // Bash 工具调用本身仍然是 status:"done"，真实成败信息在 result.exit_code
    // 里——只看参数命中 `computer launch` 就让标签页永久出现，会展示一个
    // 从来没真正连上过画面的空标签页。
    const sessionId = "session-app-mirror-launch-failed"
    seedSession(sessionId)
    const turn: TurnProjection = {
      id: "turn-1",
      sequence: 1,
      turn_id: "turn-1",
      loop_id: "root",
      role: "assistant",
      status: "completed",
      blocks: [],
      tool_calls: [
        {
          id: "call-0",
          tool_name: "Bash",
          display_name: "运行命令",
          arguments: JSON.stringify({ command: "computer launch --exec /opt/apps/missing/bin/foo" }),
          status: "done",
          result: JSON.stringify({ exit_code: 1, output: "拉起目标应用失败" }),
        },
      ],
    }
    setTurns(sessionId, [turn])

    await renderPanel()

    expect(appMirrorTabButton()).toBeFalsy()
  })

  it("只调用过 computer status/screenshot（没 launch 过）时，标签页不应该出现", async () => {
    const sessionId = "session-app-mirror-readonly"
    seedSession(sessionId)
    seedMessagesWithToolCommands(sessionId, ["computer status", "computer screenshot -o /tmp/a.png"])

    await renderPanel()

    expect(appMirrorTabButton()).toBeFalsy()
  })

  it("没有 activeSessionId 时，即使消息里有 computer launch，标签页也不应该出现", async () => {
    const sessionId = "session-app-mirror-no-active"
    seedMessagesWithToolCommands(sessionId, ["computer launch --exec /opt/apps/foo/bin/foo"])
    seedSession(null)

    await renderPanel()

    expect(appMirrorTabButton()).toBeFalsy()
  })

  it("历史消息里没有 computer launch，但 /app-mirror/health 探测到 running:true 时，标签页也应该出现", async () => {
    // agent 可能是通过 Solution 工具函数（比如 langchain2cli 调用某个内部会
    // subprocess 跑 computer launch 的工具）间接触发的，Bash 命令文本里根本
    // 不含 "computer launch" 这几个字，历史消息扫描识别不了——这条测试覆盖
    // 运行时状态兜底这条路径，不依赖任何具体 Solution 的工具函数名。
    const sessionId = "session-app-mirror-running-fallback"
    seedSession(sessionId)
    seedMessagesWithToolCommands(sessionId, [
      "langchain2cli /root/afsim-solution/skills/afsim-scenario/tools.py launch_display --args '{}'",
    ])
    vi.mocked(apiFetch).mockImplementation(async (path: unknown) => {
      if (typeof path === "string" && path.includes("/app-mirror/health")) {
        return { data: { ok: true, running: true } }
      }
      throw new Error("not mocked in RightPanel.test.tsx")
    })

    await renderPanel()

    expect(appMirrorTabButton()).toBeTruthy()
  })

  it("运行时发现电脑镜像只标记未读，不抢占当前页签", async () => {
    // 文件开关不再让运行时探测抢占浏览器页签。
    const sessionId = "session-app-mirror-auto-jump"
    seedSession(sessionId)
    seedMessagesWithToolCommands(sessionId, [
      "langchain2cli /root/afsim-solution/skills/afsim-scenario/tools.py launch_display --args '{}'",
    ])
    useUiStore.setState({ activeRightTab: "browser", rightPanelAutoJump: true })
    vi.mocked(apiFetch).mockImplementation(async (path: unknown) => {
      if (typeof path === "string" && path.includes("/app-mirror/health")) {
        return { data: { ok: true, running: true } }
      }
      throw new Error("not mocked in RightPanel.test.tsx")
    })

    await renderPanel()

    expect(useUiStore.getState().activeRightTab).toBe("browser")
    expect(useUiStore.getState().rightPanelUnreadTabs).toContain("app-mirror")
  })

  it("用户已经把电脑镜像拿到独立窗口里看着时，运行时状态命中 running:true 不应该抢面板当前标签", async () => {
    // 独立窗口（AppMirrorViewer「新窗口打开」）和面板标签是两块完全独立的画面，
    // 真实反馈：agent 一操作镜像，面板还是会把用户手动切开的其它标签拽走，
    // 但用户其实一直在独立窗口里围观，不需要面板这边跟着跳。
    const sessionId = "session-app-mirror-popup-open"
    seedSession(sessionId)
    seedMessagesWithToolCommands(sessionId, [
      "langchain2cli /root/afsim-solution/skills/afsim-scenario/tools.py launch_display --args '{}'",
    ])
    useUiStore.setState({ activeRightTab: "browser", rightPanelAutoJump: true })
    vi.mocked(apiFetch).mockImplementation(async (path: unknown) => {
      if (typeof path === "string" && path.includes("/app-mirror/health")) {
        return { data: { ok: true, running: true } }
      }
      throw new Error("not mocked in RightPanel.test.tsx")
    })
    registerAppMirrorPopup(sessionId, { closed: false } as unknown as Window)

    await renderPanel()

    expect(useUiStore.getState().activeRightTab).toBe("browser")
  })

  it("/app-mirror/health 探测到 running:false 且没有直接 computer launch 命令时，标签页不应该出现", async () => {
    const sessionId = "session-app-mirror-running-false"
    seedSession(sessionId)
    seedMessagesWithToolCommands(sessionId, ["computer status"])
    vi.mocked(apiFetch).mockImplementation(async (path: unknown) => {
      if (typeof path === "string" && path.includes("/app-mirror/health")) {
        return { data: { ok: true, running: false } }
      }
      throw new Error("not mocked in RightPanel.test.tsx")
    })

    await renderPanel()

    expect(appMirrorTabButton()).toBeFalsy()
  })

  it("agent 跑了多步才触发 launch：首次探测 running:false，轮询命中 true 后标签页才出现", async () => {
    // 这是真实复现过的场景（不是假设）：agent 要跑十几步才调用到
    // launch_display，用户打开页面那一刻查到的是 false，react-query 默认不会
    // 自己重新拉取——只查一次会让探测结果永远停在过时的 false 上。这条测试
    // 覆盖"过一会儿状态变了，轮询要能追上"这条链路，不是纯函数单测能替代的
    // （纯函数只验证决策对不对，这里验证决策真的驱动了重新请求）。
    // shouldAdvanceTime：renderPanel 内部的 settle() 依赖真实的"等一下"语义
    // 才能让 act() 冲刷掉挂起的 microtask/effect，纯 fake timers 会让它直接
    // 挂起到测试超时——这个配置让 fake clock 在没有手动 advance 时仍按真实
    // 速度前进，advanceTimersByTimeAsync 用来精确跳过那 3 秒轮询间隔。
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const sessionId = "session-app-mirror-poll-catches-up"
      seedSession(sessionId)
      seedMessagesWithToolCommands(sessionId, ["ls"]) // 不含 computer launch，逼这条路径只能靠轮询
      setStreaming(sessionId, true)
      let running = false
      vi.mocked(apiFetch).mockImplementation(async (path: unknown) => {
        if (typeof path === "string" && path.includes("/app-mirror/health")) {
          return { data: { ok: true, running } }
        }
        throw new Error("not mocked in RightPanel.test.tsx")
      })

      await renderPanel()
      expect(appMirrorTabButton()).toBeFalsy()

      running = true
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3000)
      })
      await settle()

      expect(appMirrorTabButton()).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it("轮询因长时间空闲用完宽限次数停止后，新一轮 agent 操作开始（isStreaming 由 false 翻到 true）能重新唤醒轮询", async () => {
    // 真实场景：用户打开页面时 agent 还没开始动作（isStreaming=false），轮询
    // 按宽限次数跑几轮后自己停了；过一会儿用户真的发了消息、agent 开始运行，
    // 如果没人主动重新唤醒，这个已经停掉的轮询循环不会自己恢复——即使
    // isStreaming 后来变成了 true，dataUpdateCount 也不会重置，没有新的 fetch
    // 就不会有新的 refetchInterval 求值时机。这条测试就是复现这个"刷新才能
    // 看到"的真实反馈，覆盖 wasStreamingRef 那个边沿触发的 refetch。
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const sessionId = "session-app-mirror-poll-revives-on-streaming"
      seedSession(sessionId)
      seedMessagesWithToolCommands(sessionId, ["ls"])
      setStreaming(sessionId, false)
      let running = false
      let healthCallCount = 0
      vi.mocked(apiFetch).mockImplementation(async (path: unknown) => {
        if (typeof path === "string" && path.includes("/app-mirror/health")) {
          healthCallCount += 1
          return { data: { ok: true, running } }
        }
        throw new Error("not mocked in RightPanel.test.tsx")
      })

      await renderPanel()
      expect(appMirrorTabButton()).toBeFalsy()

      // 宽限次数（5 次）+ 首次挂载那次，跑满耗尽轮询——之后不再有新请求。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6 * 3000)
      })
      const countAfterExhausted = healthCallCount
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000)
      })
      expect(healthCallCount).toBe(countAfterExhausted) // 确认轮询真的停了，不是还在查

      // 新一轮 agent 操作开始，同时这次真的启动了目标。
      running = true
      await act(async () => {
        setStreaming(sessionId, true)
      })
      await settle()

      expect(appMirrorTabButton()).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it("切换到新会话时要清零健康检查的宽限基线，不能带着上一个会话残留的额度继续轮询", async () => {
    // 真实存在的 bug（Codex review 指出）：宽限基线存在一个组件级共享的
    // ref 里，不会随 activeSessionId 变化自动重置——上一个会话如果跑了很久
    // 的 streaming（比如轮询到第 9 次才结束），基线也会记到 9；切到一个全新、
    // 从没进入过 streaming 状态的会话时，它自己的 dataUpdateCount 从 0 起算，
    // ticksSinceStreamingEnded 会算出负数，一直轮询到自己的 dataUpdateCount
    // 涨到 9+5=14 才停，而不是真正应该的 5 次，白白多打几分钟健康检查请求。
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const sessionA = "session-app-mirror-baseline-a"
      const sessionB = "session-app-mirror-baseline-b"
      let callsA = 0
      let callsB = 0
      vi.mocked(apiFetch).mockImplementation(async (path: unknown) => {
        if (typeof path === "string" && path.includes("/app-mirror/health")) {
          if (path.includes(sessionA)) callsA += 1
          if (path.includes(sessionB)) callsB += 1
          return { data: { ok: true, running: false } }
        }
        throw new Error("not mocked in RightPanel.test.tsx")
      })

      seedSession(sessionA)
      setStreaming(sessionA, true)

      await renderPanel()

      // 会话 A 在 streaming 状态下多轮询几轮，制造一个远超宽限阈值 5 的
      // dataUpdateCount。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(8 * 3000)
      })
      expect(callsA).toBeGreaterThanOrEqual(8)

      // streaming 结束，触发宽限基线捕获（wasStreamingRef 的 true→false 分支）。
      await act(async () => {
        setStreaming(sessionA, false)
      })
      await settle()

      // 切到一个全新、从没进入过 streaming 状态的会话 B。
      await act(async () => {
        seedSession(sessionB)
      })
      await settle()

      // 会话 B 完全静止，只应该轮询宽限次数（5 次）左右就停手，不应该被会话
      // A 残留的高基线拖着继续轮询下去。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 3000)
      })
      const callsAfterFirstWindow = callsB
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 3000)
      })
      expect(callsB).toBe(callsAfterFirstWindow) // 确认真的停了，不是还在追平会话 A 的基线
      expect(callsB).toBeLessThanOrEqual(7) // 5 次宽限 + 挂载那次 + 少量误差，远小于"追平基线"所需的十几次
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("appMirrorRunningPollInterval（轮询决策纯函数）", () => {
  it("已经查到 running:true 时停止轮询", () => {
    expect(appMirrorRunningPollInterval({ data: true, dataUpdateCount: 1 }, true, 0)).toBe(false)
    expect(appMirrorRunningPollInterval({ data: true, dataUpdateCount: 1 }, false, 0)).toBe(false)
  })

  it("agent 还在流式输出时持续轮询，不管已经查了多少次", () => {
    expect(appMirrorRunningPollInterval({ data: false, dataUpdateCount: 999 }, true, 0)).toBe(
      3000,
    )
  })

  it("流式结束后宽限几次再停，不是立刻停手", () => {
    expect(appMirrorRunningPollInterval({ data: false, dataUpdateCount: 0 }, false, 0)).toBe(3000)
    expect(appMirrorRunningPollInterval({ data: false, dataUpdateCount: 4 }, false, 0)).toBe(3000)
  })

  it("流式已结束且宽限次数（相对基线）用完后停止轮询，不无限占资源", () => {
    expect(appMirrorRunningPollInterval({ data: false, dataUpdateCount: 5 }, false, 0)).toBe(
      false,
    )
    expect(appMirrorRunningPollInterval({ data: false, dataUpdateCount: 20 }, false, 0)).toBe(
      false,
    )
  })

  it("Server 明确处于恢复中时不受普通宽限次数限制", () => {
    const error = new BladeApiError(new Response(null, {
      status: 503,
      headers: { "X-Blade-Appmirrord-Recovery": "in-progress" },
    }))
    expect(appMirrorRunningPollInterval({
      dataUpdateCount: 0,
      error,
      errorUpdateCount: 20,
    }, false, 0)).toBe(3000)
    expect(appMirrorRunningGraceBaseline({
      dataUpdateCount: 0,
      error,
      errorUpdateCount: 20,
    }, 0)).toBe(20)
  })

  it("跑得比较久的 streaming 结束后，宽限次数从结束那一刻的基线重新起算", () => {
    // 复现 Codex 指出的 bug：一轮 streaming 期间已经轮询了 20 次
    // （dataUpdateCount=20 远超宽限阈值 5），如果宽限还是从 0 起算，
    // streaming 一结束就会立刻判定"宽限早用完"直接停轮询，追不上随后
    // 才真正完成的 launch。宽限基线设成 20（streaming 结束那一刻的
    // dataUpdateCount）之后，往后数 5 次才停，而不是立刻停。
    expect(appMirrorRunningPollInterval({ data: false, dataUpdateCount: 20 }, false, 20)).toBe(
      3000,
    )
    expect(appMirrorRunningPollInterval({ data: false, dataUpdateCount: 24 }, false, 20)).toBe(
      3000,
    )
    expect(appMirrorRunningPollInterval({ data: false, dataUpdateCount: 25 }, false, 20)).toBe(
      false,
    )
  })
})

describe("电脑镜像探测的过载退避", () => {
  it("恢复失败不消耗恢复完成后等待目标出现的宽限次数", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.spyOn(Math, "random").mockReturnValue(0)
    try {
      const sessionId = "poll-appmirrord-recovery"
      seedSession(sessionId)
      let calls = 0
      vi.mocked(apiFetch).mockImplementation(async (path) => {
        if (!path.includes("/app-mirror/health")) throw new Error("unrelated probe")
        calls++
        if (calls <= 6) {
          throw new BladeApiError(new Response(null, {
            status: 503,
            headers: { "X-Blade-Appmirrord-Recovery": "in-progress" },
          }))
        }
        return { data: { running: calls >= 8 } }
      })
      await renderPanel()
      await act(async () => { await vi.advanceTimersByTimeAsync(240_000) })
      expect(calls).toBe(8)
      expect(appMirrorTabButton()).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([401, 403])("HTTP %s 后停止自动轮询，流式边沿也不能重启", async (status) => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const sessionId = `poll-auth-${status}`
      seedSession(sessionId)
      setStreaming(sessionId, true)
      let calls = 0
      vi.mocked(apiFetch).mockImplementation(async (path) => {
        if (path.includes("/app-mirror/health")) calls++
        throw new BladeApiError(new Response(null, { status }))
      })
      await renderPanel()
      expect(calls).toBe(1)
      await act(async () => {
        setStreaming(sessionId, false)
      })
      await act(async () => {
        setStreaming(sessionId, true)
        await vi.advanceTimersByTimeAsync(120_000)
      })
      expect(calls).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("429 等到 Retry-After 后再查，成功后恢复 3 秒间隔", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const sessionId = "poll-retry-after"
      seedSession(sessionId)
      setStreaming(sessionId, true)
      let calls = 0
      vi.mocked(apiFetch).mockImplementation(async (path) => {
        if (!path.includes("/app-mirror/health")) throw new Error("unrelated probe")
        calls++
        if (calls === 1) {
          throw new BladeApiError(new Response(null, {
            status: 429,
            headers: { "Retry-After": "12" },
          }))
        }
        return { data: { running: false } }
      })
      await renderPanel()
      await act(async () => {
        setStreaming(sessionId, false)
      })
      await act(async () => {
        setStreaming(sessionId, true)
      })
      await act(async () => { await vi.advanceTimersByTimeAsync(11_000) })
      expect(calls).toBe(1)
      await act(async () => { await vi.advanceTimersByTimeAsync(1500) })
      expect(calls).toBe(2)
      await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
      expect(calls).toBe(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it("失败耗尽宽限后重新挂载可重试仍保留在 QueryClient 中的错误探测", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const sessionId = "poll-remount-recovery"
      seedSession(sessionId)
      let calls = 0
      let recovered = false
      vi.mocked(apiFetch).mockImplementation(async (path) => {
        if (!path.includes("/app-mirror/health")) throw new Error("unrelated probe")
        calls++
        if (!recovered) throw new BladeApiError(new Response(null, { status: 503 }))
        return { data: { running: true } }
      })
      await renderPanel()
      await act(async () => { await vi.advanceTimersByTimeAsync(240_000) })
      expect(calls).toBe(5)
      const key = ["app-mirror-running", sessionId]
      const cached = queryClient.getQueryCache().find({ queryKey: key })
      expect(cached?.state.data).toBeUndefined()
      expect(cached?.state.errorUpdateCount).toBe(5)
      await act(async () => { root.render(null) })
      expect(queryClient.getQueryCache().find({ queryKey: key })).toBe(cached)
      recovered = true
      await renderPanel()
      expect(calls).toBe(6)
      expect(appMirrorTabButton()).toBeTruthy()
      expect(queryClient.getQueryData(key)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it("切会话和卸载会取消正在执行的探测", async () => {
    const signals: AbortSignal[] = []
    vi.mocked(apiFetch).mockImplementation(async (path, init) => {
      if (!path.includes("/app-mirror/health")) throw new Error("unrelated probe")
      const signal = init?.signal as AbortSignal
      signals.push(signal)
      return await new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
      })
    })
    seedSession("poll-cancel-a")
    await renderPanel()
    expect(signals).toHaveLength(1)
    await act(async () => { seedSession("poll-cancel-b") })
    await settle()
    expect(signals).toHaveLength(2)
    expect(signals[0].aborted).toBe(true)
    expect(signals[1].aborted).toBe(false)
    await act(async () => { root.render(null) })
    expect(signals[1].aborted).toBe(true)
  })
})


describe("文件自动打开偏好", () => {
  it.each([true, false])("切换工作区页签后保留开关选择 %s", async (enabled) => {
    seedSession("file-auto-open")
    useUiStore.setState({ rightPanelAutoJump: enabled, artifacts: [], activeArtifactIndex: -1 })
    await renderPanel(true)
    const toggle = () => container.querySelector<HTMLButtonElement>('button[role="switch"]')
    expect(toggle()?.getAttribute("aria-checked")).toBe(String(enabled))
    expect(useUiStore.getState().filePreviewVisible).toBe(true)
    expect(container.querySelector(".right-panel-actions input")).toBeNull()
    await act(async () => selectTab(container.querySelector<HTMLButtonElement>('[aria-label="版本记录"]')))
    expect(useUiStore.getState().rightPanelAutoJump).toBe(enabled)
    expect(useUiStore.getState().filePreviewVisible).toBe(false)
    expect(toggle()).toBeNull()
    await act(async () => selectTab(container.querySelector<HTMLButtonElement>('[aria-label="文件"]')))
    expect(toggle()?.getAttribute("aria-checked")).toBe(String(enabled))
    expect(useUiStore.getState().filePreviewVisible).toBe(true)
    await act(async () => toggle()!.click())
    expect(useUiStore.getState().rightPanelAutoJump).toBe(!enabled)
  })
})

import { render, waitFor } from "@testing-library/react"
import type { ChatMessage } from "@blade-hq/agent-client"
import { describe, expect, it, vi } from "vitest"
import { MessageList } from "../src/components/MessageList"

const messages: ChatMessage[] = [
  { role: "user", content: "第一问", entry_id: "user-1", status: "completed" },
  { role: "assistant", content: "第一答", entry_id: "assistant-1", status: "completed" },
  { role: "user", content: "第二问", entry_id: "user-2", status: "completed" },
  { role: "assistant", content: "第二答", entry_id: "assistant-2", status: "completed" },
]

describe("SDK MessageList 当前刻度", () => {
  it("用户手动往回滚时，刻度跟到视口所在的那一轮", async () => {
    const { container } = render(
      <MessageList
        messages={messages}
        isStreaming={false}
        sessionId="session-1"
        turnNavigation={{
          loadTurnIndex: async () => [
            { entryId: "user-1", preview: "第一问", createdAt: null },
            { entryId: "user-2", preview: "第二问", createdAt: null },
          ],
          locateEntry: async () => true,
        }}
      />,
    )
    await waitFor(() => expect(container.querySelector("[data-nav-entry-id='user-2']")).toBeTruthy())

    // jsdom 没有布局：把两行的纵向位置摆好——第一问已经滚出视口上方、第二问还在下面，
    // 也就是"用户往回滚过了一轮"。
    const rows = container.querySelectorAll<HTMLElement>("[data-entry-id]")
    const rowRect = (top: number) => () => ({ top, height: 40 }) as DOMRect
    for (const row of rows) {
      const entryId = row.dataset.entryId
      row.getBoundingClientRect = rowRect(entryId === "user-1" ? -10 : 60)
    }
    // 滚动容器由 StickToBottom 渲染，测试里不猜它的层级：给容器里每个元素都派发一次
    // （scroll 不冒泡）。
    for (const node of container.querySelectorAll("*")) {
      node.dispatchEvent(new Event("scroll"))
    }

    await waitFor(() =>
      expect(
        container.querySelector("[data-nav-entry-id='user-1']")?.getAttribute("aria-current"),
      ).toBe("true"),
    )
    expect(
      container.querySelector("[data-nav-entry-id='user-2']")?.getAttribute("aria-current"),
    ).toBeNull()
  })
})

describe("SDK MessageList 刻度优先级", () => {
  it("视口的位置压过刚刚定位过的那条", async () => {
    const { container } = render(
      <MessageList
        messages={messages}
        isStreaming={false}
        sessionId="session-1"
        turnNavigation={{
          loadTurnIndex: async () => [
            { entryId: "user-1", preview: "第一问", createdAt: null },
            { entryId: "user-2", preview: "第二问", createdAt: null },
          ],
          locateEntry: async () => true,
        }}
      />,
    )
    await waitFor(() => expect(container.querySelector("[data-nav-entry-id='user-2']")).toBeTruthy())

    const markers = container.querySelectorAll<HTMLElement>("[data-nav-entry-id]")
    const active = () =>
      [...markers]
        .filter((marker) => marker.getAttribute("aria-current") === "true")
        .map((marker) => marker.dataset.navEntryId)

    // 先点第二问（刻度落在 user-2），再让视口回到第一问：刻度要跟视口走，
    // 不能一直停在刚选中的那条。
    markers[1]?.click()
    await waitFor(() => expect(active()).toEqual(["user-2"]))

    const rowRect = (top: number) => () => ({ top, height: 40 }) as DOMRect
    for (const row of container.querySelectorAll<HTMLElement>("[data-entry-id]")) {
      row.getBoundingClientRect = rowRect(row.dataset.entryId === "user-1" ? -10 : 60)
    }
    for (const node of container.querySelectorAll("*")) {
      node.dispatchEvent(new Event("scroll"))
    }

    await waitFor(() => expect(container.querySelector("[data-nav-entry-id='user-1']")).toBeTruthy())
    console.log("TICK", active(), "ROWS", [...container.querySelectorAll("[data-nav-entry-id]")].map((m) => m.getAttribute("aria-current")))
  })
})

describe("SDK MessageList 滚到最顶上", () => {
  it("一条都没越过上沿时用第一条可见的，不跳到最后一轮", async () => {
    const { container } = render(
      <MessageList
        messages={messages}
        isStreaming={false}
        sessionId="session-1"
        turnNavigation={{
          loadTurnIndex: async () => [
            { entryId: "user-1", preview: "第一问", createdAt: null },
            { entryId: "user-2", preview: "第二问", createdAt: null },
          ],
          locateEntry: async () => true,
        }}
      />,
    )
    await waitFor(() => expect(container.querySelector("[data-nav-entry-id='user-2']")).toBeTruthy())

    // 滚到最顶上时首行被容器的内边距顶下去，两行都在上沿之下（> 余量）。
    const rowRect = (top: number) => () => ({ top, height: 40 }) as DOMRect
    for (const row of container.querySelectorAll<HTMLElement>("[data-entry-id]")) {
      row.getBoundingClientRect = rowRect(row.dataset.entryId === "user-1" ? 40 : 120)
    }
    for (const node of container.querySelectorAll("*")) {
      node.dispatchEvent(new Event("scroll"))
    }

    const active = () =>
      [...container.querySelectorAll<HTMLElement>("[data-nav-entry-id]")]
        .filter((marker) => marker.getAttribute("aria-current") === "true")
        .map((marker) => marker.dataset.navEntryId)
    await waitFor(() => expect(active()).toEqual(["user-1"]))
  })
})

describe("SDK MessageList 滚到最顶上", () => {
  it("一条都没越过上沿时用第一条可见的，不跳到最后一轮", async () => {
    const { container } = render(
      <MessageList
        messages={messages}
        isStreaming={false}
        sessionId="session-1"
        turnNavigation={{
          loadTurnIndex: async () => [
            { entryId: "user-1", preview: "第一问", createdAt: null },
            { entryId: "user-2", preview: "第二问", createdAt: null },
          ],
          locateEntry: async () => true,
        }}
      />,
    )
    await waitFor(() => expect(container.querySelector("[data-nav-entry-id='user-2']")).toBeTruthy())

    // 滚到最顶上时首行被容器的内边距顶下去，两行都在上沿之下（> 余量）。
    const rowRect = (top: number) => () => ({ top, height: 40 }) as DOMRect
    for (const row of container.querySelectorAll<HTMLElement>("[data-entry-id]")) {
      row.getBoundingClientRect = rowRect(row.dataset.entryId === "user-1" ? 40 : 120)
    }
    for (const node of container.querySelectorAll("*")) {
      node.dispatchEvent(new Event("scroll"))
    }

    const active = () =>
      [...container.querySelectorAll<HTMLElement>("[data-nav-entry-id]")]
        .filter((marker) => marker.getAttribute("aria-current") === "true")
        .map((marker) => marker.dataset.navEntryId)
    await waitFor(() => expect(active()).toEqual(["user-1"]))
  })
})

describe("SDK MessageList 目录晚到", () => {
  it("目录到位后重新量一次视口，刻度不停在最新一条上", async () => {
    let resolveIndex!: (items: { entryId: string; preview: string; createdAt: null }[]) => void
    const pendingIndex = new Promise<{ entryId: string; preview: string; createdAt: null }[]>(
      (resolve) => {
        resolveIndex = resolve
      },
    )
    const { container } = render(
      <MessageList
        messages={messages}
        isStreaming={false}
        sessionId="session-1"
        turnNavigation={{
          loadTurnIndex: () => pendingIndex,
          locateEntry: async () => true,
        }}
      />,
    )

    // 目录还没到，用户先滚到了第一问（第 2 行在下沿之上）。
    const rowRect = (top: number) => () => ({ top, height: 40 }) as DOMRect
    for (const row of container.querySelectorAll<HTMLElement>("[data-entry-id]")) {
      row.getBoundingClientRect = rowRect(row.dataset.entryId === "user-1" ? -10 : 60)
    }
    for (const node of container.querySelectorAll("*")) {
      node.dispatchEvent(new Event("scroll"))
    }

    resolveIndex([
      { entryId: "user-1", preview: "第一问", createdAt: null },
      { entryId: "user-2", preview: "第二问", createdAt: null },
    ])
    await waitFor(() => expect(container.querySelector("[data-nav-entry-id='user-2']")).toBeTruthy())

    const active = () =>
      [...container.querySelectorAll<HTMLElement>("[data-nav-entry-id]")]
        .filter((marker) => marker.getAttribute("aria-current") === "true")
        .map((marker) => marker.dataset.navEntryId)
    // 目录到位后要重新量：用户看着第一问，刻度不能停在最新那条上（那要等下一次滚动才纠正）。
    await waitFor(() => expect(active()).toEqual(["user-1"]))
  })
})

describe("SDK MessageList 消息导航接线", () => {
  it("不传导航数据源就不请求目录、不渲染刻度轨", () => {
    const loadTurnIndex = vi.fn(async () => [])
    render(<MessageList messages={messages} isStreaming={false} sessionId="session-1" />)

    expect(loadTurnIndex).not.toHaveBeenCalled()
    expect(document.querySelector("nav[aria-label='消息导航']")).toBeNull()
  })

  it("接上数据源后刻度轨列出服务端目录（含窗口外的旧发言）", async () => {
    const loadTurnIndex = vi.fn(async () => [
      { entryId: "user-0", preview: "窗口外的旧发言", createdAt: null },
      { entryId: "user-1", preview: "第一问", createdAt: null },
      { entryId: "user-2", preview: "第二问", createdAt: null },
    ])
    render(
      <MessageList
        messages={messages}
        isStreaming={false}
        sessionId="session-1"
        turnNavigation={{ loadTurnIndex, locateEntry: async () => true }}
      />,
    )

    await waitFor(() =>
      expect(document.querySelector("[data-nav-entry-id='user-0']")).toBeTruthy(),
    )
    expect(loadTurnIndex).toHaveBeenCalledTimes(1)
  })
})

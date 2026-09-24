// @vitest-environment jsdom
import { StrictMode } from "react"
import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { SessionTurnIndexItem } from "@blade-hq/agent-client/internal"
import {
  TURN_NAV_HIGHLIGHT_CLASS,
  turnNavItemsFromMessages,
  useTurnNavigation,
  type TurnNavigationOptions,
  type TurnNavItem,
} from "../src/hooks/use-turn-navigation"

/** 服务端目录的形状（hook 自己把它转成轨道条目）。 */
function navItems(count: number): SessionTurnIndexItem[] {
  return Array.from({ length: count }, (_, index) => ({
    entryId: `entry-${index + 1}`,
    preview: `第 ${index + 1} 条发言`,
    createdAt: null,
  }))
}

/** 轨道条目的形状：没有目录来源的宿主（分享页）直接给这个。 */
function fallbackItems(count: number): TurnNavItem[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `entry-${index + 1}`,
    title: `第 ${index + 1} 条发言`,
  }))
}

/** 目标行：`scrollIntoView` 是可观察的副作用，高亮类名就是 DOM 上的类。 */
function makeRow(entryId: string): HTMLElement {
  const row = document.createElement("div")
  row.dataset.entryId = entryId
  row.scrollIntoView = vi.fn()
  document.body.append(row)
  return row
}

function options(overrides: Partial<TurnNavigationOptions> = {}): TurnNavigationOptions {
  return {
    sessionId: "s1",
    getLoadedEntryElement: () => null,
    locateEntry: async () => true,
    ...overrides,
  }
}

afterEach(() => {
  document.body.innerHTML = ""
})

describe("useTurnNavigation", () => {
  it("点击已加载的发言直接滚动并高亮，不发定位请求", async () => {
    const row = makeRow("entry-1")
    const locateEntry = vi.fn(async () => true)
    const beforeSeek = vi.fn()
    const { result } = renderHook(() =>
      useTurnNavigation(
        options({
          loadTurnIndex: async () => navItems(3),
          getLoadedEntryElement: () => row,
          locateEntry,
          beforeSeek,
        }),
      ),
    )

    await waitFor(() => expect(result.current.items).toHaveLength(3))
    act(() => result.current.selectEntry("entry-1"))

    expect(locateEntry).not.toHaveBeenCalled()
    // 定位前先让宿主交出滚动控制权，否则它会把视口拽走。
    expect(beforeSeek).toHaveBeenCalledWith("entry-1")
    expect(row.scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "center" })
    expect(row.classList.contains(TURN_NAV_HIGHLIGHT_CLASS)).toBe(true)
    expect(result.current.loadingEntryId).toBeNull()
    expect(result.current.error).toBeNull()
  })

  it("点击窗口外的发言只发一次定位请求，目标行挂出来后滚动并高亮", async () => {
    let row: HTMLElement | null = null
    const locateEntry = vi.fn(async () => true)
    const { result } = renderHook(() =>
      useTurnNavigation(
        options({
          loadTurnIndex: async () => navItems(3),
          // 定位提交后目标行才挂出来：第一次查不到、给宿主一帧去挂载。
          getLoadedEntryElement: () => row,
          locateEntry,
        }),
      ),
    )
    await waitFor(() => expect(result.current.items).toHaveLength(3))

    act(() => result.current.selectEntry("entry-1"))
    expect(result.current.loadingEntryId).toBe("entry-1")

    row = makeRow("entry-1")
    await waitFor(() => expect(row?.scrollIntoView).toHaveBeenCalled())
    expect(locateEntry).toHaveBeenCalledTimes(1)
    expect(locateEntry).toHaveBeenCalledWith("entry-1")
    await waitFor(() => expect(result.current.loadingEntryId).toBeNull())
    expect(result.current.error).toBeNull()
    expect(row?.classList.contains(TURN_NAV_HIGHLIGHT_CLASS)).toBe(true)
  })

  it("目标行还没挂出来时先请宿主把它挂出来，下一帧找到才滚", async () => {
    let row: HTMLElement | null = null
    const revealEntry = vi.fn(() => {
      // 宿主的挂载动作在这一帧生效（虚拟列表滚到那一行才会渲染它）。
      row = makeRow("entry-2")
    })
    const { result } = renderHook(() =>
      useTurnNavigation(
        options({
          loadTurnIndex: async () => navItems(3),
          getLoadedEntryElement: () => row,
          revealEntry,
        }),
      ),
    )
    await waitFor(() => expect(result.current.items).toHaveLength(3))

    await act(async () => {
      result.current.selectEntry("entry-2")
    })

    await waitFor(() => expect(row?.scrollIntoView).toHaveBeenCalled())
    expect(revealEntry).toHaveBeenCalledWith("entry-2")
  })

  it("定位失败保留原窗口、给出可重试提示，重试就是再点一次", async () => {
    const locateEntry = vi.fn(async () => false)
    const { result } = renderHook(() =>
      useTurnNavigation(
        options({ loadTurnIndex: async () => navItems(3), locateEntry }),
      ),
    )
    await waitFor(() => expect(result.current.items).toHaveLength(3))

    await act(async () => {
      result.current.selectEntry("entry-2")
    })

    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(result.current.failedEntryId).toBe("entry-2")
    expect(result.current.loadingEntryId).toBeNull()

    await act(async () => {
      result.current.selectEntry("entry-2")
    })
    await waitFor(() => expect(locateEntry).toHaveBeenCalledTimes(2))
  })

  it("定位成功但目标行始终没挂出来时给可重试提示，不滚动到别处", async () => {
    const locateEntry = vi.fn(async () => true)
    const { result } = renderHook(() =>
      useTurnNavigation(
        options({ loadTurnIndex: async () => navItems(3), locateEntry }),
      ),
    )
    await waitFor(() => expect(result.current.items).toHaveLength(3))

    await act(async () => {
      result.current.selectEntry("entry-3")
    })

    await waitFor(() => expect(result.current.error).not.toBeNull(), { timeout: 3000 })
    expect(result.current.failedEntryId).toBe("entry-3")
  })

  it("换目标时上一条的高亮真正摘掉，不会两条一起亮", async () => {
    const first = makeRow("entry-1")
    const second = makeRow("entry-2")
    const { result } = renderHook(() =>
      useTurnNavigation(
        options({
          loadTurnIndex: async () => navItems(3),
          getLoadedEntryElement: (entryId) =>
            entryId === "entry-1" ? first : entryId === "entry-2" ? second : null,
        }),
      ),
    )
    await waitFor(() => expect(result.current.items).toHaveLength(3))

    act(() => result.current.selectEntry("entry-1"))
    act(() => result.current.selectEntry("entry-2"))

    expect(first.classList.contains(TURN_NAV_HIGHLIGHT_CLASS)).toBe(false)
    expect(second.classList.contains(TURN_NAV_HIGHLIGHT_CLASS)).toBe(true)
  })

  it("已加载但还没挂出来的发言：请宿主挂出来再滚，不发定位请求", async () => {
    let row: HTMLElement | null = null
    const locateEntry = vi.fn(async () => true)
    const revealEntry = vi.fn(() => {
      row = makeRow("entry-2")
    })
    const { result } = renderHook(() =>
      useTurnNavigation(
        options({
          loadTurnIndex: async () => navItems(3),
          getLoadedEntryElement: () => row,
          // 这一条在已加载窗口里，只是虚拟列表还没把它挂出来。
          isEntryLoaded: (entryId) => entryId === "entry-2",
          revealEntry,
          locateEntry,
        }),
      ),
    )
    await waitFor(() => expect(result.current.items).toHaveLength(3))

    await act(async () => {
      result.current.selectEntry("entry-2")
    })

    expect(revealEntry).toHaveBeenCalledWith("entry-2")
    await waitFor(() => expect(row?.scrollIntoView).toHaveBeenCalled())
    // 已加载的发言一次定位请求都不该发——分享页上更没有这个接口。
    expect(locateEntry).not.toHaveBeenCalled()
    expect(result.current.loadingEntryId).toBeNull()
  })


  it("已加载却始终挂不出来的发言：到此为止，不发定位请求", async () => {
    const locateEntry = vi.fn(async () => true)
    const { result } = renderHook(() =>
      useTurnNavigation(
        options({
          loadTurnIndex: async () => navItems(2),
          // 在窗口里，但宿主的 revealEntry 挂不出对应的行（分享页这类宿主也没有定位接口）。
          isEntryLoaded: () => true,
          getLoadedEntryElement: () => null,
          revealEntry: () => {},
          locateEntry,
        }),
      ),
    )
    await waitFor(() => expect(result.current.items).toHaveLength(2))

    act(() => result.current.selectEntry("entry-1"))

    await waitFor(() => expect(result.current.failedEntryId).toBe("entry-1"))
    // "已加载就不发请求"是这个入口的约定；落到定位会推着宿主去发一次注定失败的请求，
    // 用户看到的还是"定位失败"，跟真实原因（渲染没跟上）对不上。
    expect(locateEntry).not.toHaveBeenCalled()
    expect(result.current.error).toContain("没能滚动到它")
  })






  it("在途定位期间点已加载的发言：加载态退掉，旧定位不再落地", async () => {
    let resolveLocate!: (value: boolean) => void
    const locateEntry = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveLocate = resolve
        }),
    )
    const row = makeRow("entry-2")
    const { result } = renderHook(() =>
      useTurnNavigation(
        options({
          loadTurnIndex: async () => navItems(3),
          getLoadedEntryElement: (entryId) => (entryId === "entry-2" ? row : null),
          locateEntry,
        }),
      ),
    )
    await waitFor(() => expect(result.current.items).toHaveLength(3))

    act(() => result.current.selectEntry("entry-1"))
    expect(result.current.loadingEntryId).toBe("entry-1")

    act(() => result.current.selectEntry("entry-2"))
    // 加载态属于上一次定位：它已经被取代，提示不能一直挂着。
    expect(result.current.loadingEntryId).toBeNull()
    expect(row.scrollIntoView).toHaveBeenCalled()

    await act(async () => {
      resolveLocate(true)
    })
    await waitFor(() => expect(locateEntry).toHaveBeenCalledTimes(1))
    expect(result.current.loadingEntryId).toBeNull()
    expect(result.current.error).toBeNull()
  })

  it("切会话后的那一帧不再显示上一个会话的目录", async () => {
    const loadTurnIndex = vi.fn(async () => navItems(3))
    const { result, rerender } = renderHook(
      ({ sessionId }: { sessionId: string }) =>
        useTurnNavigation(options({ sessionId, loadTurnIndex })),
      { initialProps: { sessionId: "s1" } },
    )
    await waitFor(() => expect(result.current.items).toHaveLength(3))

    // 作废是 effect 里做的：切会话的那一次渲染必须自己就把旧目录挡在外面，
    // 否则这一帧列的是别的会话的发言，点下去还会拿旧 entry id 去定位。
    rerender({ sessionId: "s2" })
    expect(result.current.items).toHaveLength(0)
    await waitFor(() => expect(result.current.items).toHaveLength(3))
  })

  it("locateEntry 直接 reject 也按定位失败处理，加载态不会挂着", async () => {
    const locateEntry = vi.fn(async () => {
      throw new Error("network down")
    })
    const { result } = renderHook(() =>
      useTurnNavigation(options({ loadTurnIndex: async () => navItems(3), locateEntry })),
    )
    await waitFor(() => expect(result.current.items).toHaveLength(3))

    await act(async () => {
      result.current.selectEntry("entry-2")
    })

    await waitFor(() => expect(result.current.error).not.toBeNull())
    expect(result.current.loadingEntryId).toBeNull()
    expect(result.current.failedEntryId).toBe("entry-2")
  })

  it("切换会话丢弃在途定位：晚到的结果不再滚动、不再写状态", async () => {
    let resolveLocate!: (value: boolean) => void
    const locateEntry = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveLocate = resolve
        }),
    )
    const row = makeRow("entry-1")
    let rowVisible = false
    const { result, rerender } = renderHook(
      ({ sessionId }: { sessionId: string }) =>
        useTurnNavigation(
          options({
            sessionId,
            loadTurnIndex: async () => navItems(3),
            getLoadedEntryElement: () => (rowVisible ? row : null),
            locateEntry,
          }),
        ),
      { initialProps: { sessionId: "s1" } },
    )
    await waitFor(() => expect(result.current.items).toHaveLength(3))

    act(() => result.current.selectEntry("entry-9"))
    // 定位请求在途时目标行出现了，但会话已经切走：这份结果必须丢掉。
    rowVisible = true
    rerender({ sessionId: "s2" })
    await act(async () => {
      resolveLocate(true)
    })

    expect(row.scrollIntoView).not.toHaveBeenCalled()
    expect(result.current.loadingEntryId).toBeNull()
    expect(result.current.activeEntryId).toBeNull()
  })

  it("连点两条时后一条接手：先前那条的定位结果被丢弃", async () => {
    const resolvers: Array<(value: boolean) => void> = []
    const locateEntry = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolvers.push(resolve)
        }),
    )
    const rows = new Map<string, HTMLElement>()
    const { result } = renderHook(() =>
      useTurnNavigation(
        options({
          loadTurnIndex: async () => navItems(3),
          getLoadedEntryElement: (entryId) => rows.get(entryId) ?? null,
          locateEntry,
        }),
      ),
    )
    await waitFor(() => expect(result.current.items).toHaveLength(3))

    act(() => result.current.selectEntry("entry-1"))
    act(() => result.current.selectEntry("entry-2"))
    rows.set("entry-1", makeRow("entry-1"))
    rows.set("entry-2", makeRow("entry-2"))

    await act(async () => {
      resolvers[0]?.(true)
      resolvers[1]?.(true)
    })

    await waitFor(() => expect(rows.get("entry-2")?.scrollIntoView).toHaveBeenCalled())
    expect(rows.get("entry-1")?.scrollIntoView).not.toHaveBeenCalled()
  })

  it("timeline 被重写（rewind）时当场丢掉旧目录，重新拉一份", async () => {
    const loadTurnIndex = vi
      .fn<() => Promise<SessionTurnIndexItem[]>>()
      .mockResolvedValueOnce(navItems(2))
      .mockResolvedValueOnce(navItems(5))
    const { result, rerender } = renderHook(
      ({ rewriteKey }: { rewriteKey: number }) =>
        useTurnNavigation(options({ loadTurnIndex, rewriteKey })),
      { initialProps: { rewriteKey: 0 } },
    )
    await waitFor(() => expect(result.current.items).toHaveLength(2))

    rerender({ rewriteKey: 1 })

    // 旧条目（被丢弃分支的 entry id）立刻不可用，不是等新目录回来才换。
    expect(result.current.items).toHaveLength(0)
    await waitFor(() => expect(result.current.items).toHaveLength(5))
  })

  it("目录刷新失败时保留同一会话上一份可用目录", async () => {
    const loadTurnIndex = vi
      .fn<() => Promise<SessionTurnIndexItem[]>>()
      .mockResolvedValueOnce(navItems(4))
      .mockRejectedValueOnce(new Error("network"))
    const { result, rerender } = renderHook(
      ({ reloadKey }: { reloadKey: string }) =>
        useTurnNavigation(options({ loadTurnIndex, reloadKey })),
      { initialProps: { reloadKey: "entry-4" } },
    )
    await waitFor(() => expect(result.current.items).toHaveLength(4))

    rerender({ reloadKey: "entry-9" })

    await waitFor(() => expect(loadTurnIndex).toHaveBeenCalledTimes(2))
    expect(result.current.items).toHaveLength(4)
  })

  it("切会话时取消的是旧数据源那份回调", async () => {
    const calls: string[] = []
    const view = renderHook(
      ({ sessionId, cancelPendingLocate }: { sessionId: string; cancelPendingLocate: () => void }) =>
        useTurnNavigation(
          options({
            sessionId,
            loadTurnIndex: async () => navItems(2),
            locateEntry: vi.fn(() => new Promise<boolean>(() => {})),
            cancelPendingLocate,
          }),
        ),
      { initialProps: { sessionId: "s1", cancelPendingLocate: () => calls.push("s1") } },
    )
    await waitFor(() => expect(view.result.current.items).toHaveLength(2))

    calls.length = 0
    // 会话和回调一起换掉：这一提交里作废要先读到**旧**数据源那份回调（回调 ref 的发布会排在它之后）。
    view.rerender({ sessionId: "s2", cancelPendingLocate: () => calls.push("s2") })

    expect(calls).toEqual(["s1"])
  })

  it("宿主不给 sessionId 时兜底条目照样显示", async () => {
    const row = makeRow("entry-1")
    const { result } = renderHook(() =>
      useTurnNavigation({
        loadTurnIndex: undefined,
        locateEntry: async () => true,
        fallbackItems: fallbackItems(3),
        getLoadedEntryElement: (entryId) => (entryId === "entry-1" ? row : null),
      }),
    )

    // 只给 fallbackItems 的静态接入方（分享页那类）没有 sessionId：兜底条目必须照常给出来，
    // 不能因为"记下来的 null"和"传进来的 undefined"比不相等就一条都不显示。
    await waitFor(() => expect(result.current.items).toHaveLength(3))
  })

  it("没有目录来源时不请求目录，只用兜底条目", async () => {
    const loadTurnIndex = vi.fn(async () => navItems(3))
    const locateEntry = vi.fn(async () => false)
    const { result } = renderHook(() =>
      useTurnNavigation(options({ loadTurnIndex: undefined, fallbackItems: fallbackItems(2), locateEntry })),
    )

    expect(loadTurnIndex).not.toHaveBeenCalled()
    expect(result.current.items).toHaveLength(2)
  })

  it("定位失败会重新拉一次目录：目录可能已经过期（rewind 换了分支）", async () => {
    const loadTurnIndex = vi.fn(async () => navItems(3))
    const locateEntry = vi.fn(async () => false)
    const { result } = renderHook(() =>
      useTurnNavigation(options({ loadTurnIndex, locateEntry })),
    )
    await waitFor(() => expect(result.current.items).toHaveLength(3))

    await act(async () => {
      result.current.selectEntry("entry-1")
    })

    await waitFor(() => expect(loadTurnIndex).toHaveBeenCalledTimes(2))
  })
})

describe("turnNavItemsFromMessages", () => {
  it("只收渲染得出来的根循环用户发言，标题与服务端目录同一口径", () => {
    const long = "内容".repeat(60)
    const items = turnNavItemsFromMessages([
      { role: "user", content: "第一问", entry_id: "u1", loop_name: "root" },
      { role: "assistant", content: "回复", entry_id: "a1", loop_name: "root" },
      { role: "user", content: "子循环里的发言", entry_id: "u2", loop_name: "child" },
      {
        role: "user",
        content: "<system-reminder>内部提示</system-reminder>",
        entry_id: "u3",
        loop_name: "root",
      },
      { role: "user", content: long, entry_id: "u4", loop_name: "root" },
      { role: "user", content: "没有 id", loop_name: "root" },
    ])

    expect(items.map((item) => item.id)).toEqual(["u1", "u4"])
    expect(items[0]?.title).toBe("第一问")
    // 与目录接口一样截 80 字并加省略号：否则索引没到时标题会跳一次。
    expect(items[1]?.title).toBe(`${long.slice(0, 80)}…`)
  })
})

// @vitest-environment jsdom

import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { TurnProjection } from "../../../schemas/projection"
import { LatencyWaterfall, type LatencyWaterfallProps } from "./LatencyWaterfall"
import type { Span } from "./coordinates"
import type { WaterfallRecord } from "./records"

type FilterChange = LatencyWaterfallProps["onFilterChange"]

interface FilterCall {
  records: WaterfallRecord[] | null
  range: Span | null
}

const TRACK_WIDTH_PX = 600

function turn(overrides: Partial<TurnProjection>): TurnProjection {
  return {
    id: "t",
    sequence: 1,
    turn_id: "t",
    loop_id: "root",
    role: "assistant",
    status: "completed",
    blocks: [],
    tool_calls: [],
    has_reported_timing: true,
    ...overrides,
  } as TurnProjection
}

/** 六条记录：等宽序列模式下域为 [0,6)，每条占 1。 */
function turns(): TurnProjection[] {
  return [
    turn({ turn_id: "u1", role: "user", started_at: "2026-01-01T00:00:00.000Z" }),
    turn({ turn_id: "a1", started_at: "2026-01-01T00:00:01.000Z", duration_ms: 1200 }),
    turn({ turn_id: "a2", started_at: "2026-01-01T00:00:02.000Z", duration_ms: 800 }),
    turn({ turn_id: "a3", started_at: "2026-01-01T00:00:03.000Z", duration_ms: 900 }),
    turn({ turn_id: "a4", started_at: "2026-01-01T00:00:04.000Z", duration_ms: 700 }),
    turn({ turn_id: "a5", started_at: "2026-01-01T00:00:05.000Z", duration_ms: 600 }),
  ]
}

function pointer(type: string, clientX: number, buttons: number) {
  // jsdom 没有 PointerEvent；React 的 onPointer* 只读原生事件上的坐标字段，
  // MouseEvent 带得齐这些字段。
  return new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX,
    clientY: 10,
    button: 0,
    buttons,
  })
}

vi.hoisted(() => {
  // 与 DeveloperMessageList.test.ts 同一约定：显式声明 act 环境，避免 React 19
  // 在测试里反复输出 "not configured to support act(...)"。
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

describe("耗时瀑布拖选阈值", () => {
  let container: HTMLDivElement
  let root: Root
  let onFilterChange: (records: WaterfallRecord[] | null, range: Span | null) => void
  let filterCalls: FilterCall[]

  beforeEach(() => {
    container = document.createElement("div")
    document.body.appendChild(container)
    // jsdom 的所有布局都是 0；给轨道一个固定宽度，让屏幕像素坐标有意义。
    const original = Element.prototype.getBoundingClientRect
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const rect = original.call(this)
      if ((this as HTMLElement).getAttribute?.("aria-label") === "耗时瀑布概览") {
        return { ...rect, x: 0, left: 0, top: 0, width: TRACK_WIDTH_PX, height: 50 } as DOMRect
      }
      return rect
    } as typeof Element.prototype.getBoundingClientRect)
    filterCalls = []
    onFilterChange = (records, range) => {
      filterCalls.push({ records, range })
    }
    root = createRoot(container)
    act(() => {
      root.render(
        createElement(LatencyWaterfall, {
          sessionId: "s1",
          turns: turns(),
          selectedRecordId: null,
          onSelectRecord: () => {},
          onFilterChange,
        }),
      )
    })
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.restoreAllMocks()
    window.localStorage.clear()
  })

  function track(): HTMLElement {
    const element = container.querySelector<HTMLElement>('[aria-label="耗时瀑布概览"]')
    if (!element) throw new Error("track not found")
    return element
  }

  it("默认等宽序列模式的拖选按屏幕像素判断阈值", () => {
    // 等宽序列的域是 [0,6)：同样 120px 的拖拽只相当于 1.2 个域单位。
    // 若阈值误用域单位，1.2 < 3 会被当成点击而不产生选区。
    const element = track()
    act(() => {
      element.dispatchEvent(pointer("pointerdown", 60, 1))
      element.dispatchEvent(pointer("pointermove", 180, 1))
      element.dispatchEvent(pointer("pointerup", 180, 0))
    })
    expect(filterCalls.length).toBeGreaterThan(0)
    const last = filterCalls.at(-1) as FilterCall
    expect(last.range).not.toBeNull()
    expect(last.records).not.toBeNull()
    expect((last.records ?? []).length).toBeGreaterThan(0)
    // 拖选的区间必须落在等宽序列的域 [0,6) 内且非零宽。
    expect(last.range!.end).toBeGreaterThan(last.range!.start)
    expect(last.range!.end).toBeLessThanOrEqual(6)
  })

  it("小于阈值（3px）的移动仍然算点击，不产生选区", () => {
    const element = track()
    act(() => {
      element.dispatchEvent(pointer("pointerdown", 60, 1))
      element.dispatchEvent(pointer("pointermove", 62, 1))
      element.dispatchEvent(pointer("pointerup", 62, 0))
    })
    // 只有"清除选区"的那一次调用，不得提交任何区间。
    expect(filterCalls.filter((call) => call.range !== null)).toHaveLength(0)
  })

  it("模式切换清除选区和缩放但保留记录选中 ID", () => {
    const element = track()
    act(() => {
      element.dispatchEvent(pointer("pointerdown", 60, 1))
      element.dispatchEvent(pointer("pointermove", 300, 1))
      element.dispatchEvent(pointer("pointerup", 300, 0))
    })
    expect(filterCalls.at(-1)?.range).not.toBeNull()
    const switchButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>("fieldset button"),
    ).find((button) => button.textContent === "真实时间轴")
    act(() => switchButton?.click())
    // 切模式清空选区（提交 null），记录选中由宿主保留。
    expect(filterCalls.at(-1)?.range).toBeNull()
    expect(window.localStorage.getItem("blade.developer.waterfall.mode")).toBe("actual")
  })

  it("关键交互控件可达：四模式、缩放与清除", () => {
    const labels = Array.from(
      container.querySelectorAll<HTMLButtonElement>("fieldset button"),
    ).map((button) => button.textContent)
    expect(labels).toEqual(["等宽序列", "耗时去空档", "时间起点", "真实时间轴"])
    const ariaLabels = Array.from(container.querySelectorAll("button")).map((button) =>
      button.getAttribute("aria-label"),
    )
    expect(ariaLabels).toContain("放大时间轴")
    expect(ariaLabels).toContain("缩小时间轴")
    expect(
      Array.from(container.querySelectorAll("button")).some(
        (button) => button.textContent === "清除缩放与选区",
      ),
    ).toBe(true)
  })
})

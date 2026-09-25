import { describe, expect, it, vi } from "vitest"
import {
  filterKbSuggestions,
  notifyWhenKbSuggestionsArriveLate,
  toKbSuggestionItems,
  withKbSuggestionTimeout,
} from "../../src/rich-input/lib/kb-suggestions"

const items = toKbSuggestionItems([
  { id: 3, name: "季度报告库", description: "各季度经营分析" },
  { id: 5, name: "制度库", description: null },
])

describe("kb suggestions", () => {
  it("把 /api/kb 的条目整成菜单候选", () => {
    expect(items).toEqual([
      { kind: "kb", kbId: 3, name: "季度报告库", description: "各季度经营分析" },
      { kind: "kb", kbId: 5, name: "制度库", description: "" },
    ])
  })

  it("空 query 全列，按名称或描述子串过滤（不区分大小写）", () => {
    expect(filterKbSuggestions(items, "")).toHaveLength(2)
    expect(filterKbSuggestions(items, "制度").map((item) => item.kbId)).toEqual([5])
    expect(filterKbSuggestions(items, "经营").map((item) => item.kbId)).toEqual([3])
    expect(filterKbSuggestions(items, "不存在")).toEqual([])
  })

  it("用户在翻目录（带路径分隔符）时知识库分组收起", () => {
    expect(filterKbSuggestions(items, "docs/")).toEqual([])
    expect(filterKbSuggestions(items, "C:\\Users")).toEqual([])
  })
})

describe("withKbSuggestionTimeout", () => {
  it("知识库请求在超时内完成：正常返回它的结果", async () => {
    vi.useFakeTimers()
    try {
      const promise = withKbSuggestionTimeout(Promise.resolve(items), 300)
      await vi.advanceTimersByTimeAsync(0)
      expect(await promise).toEqual(items)
    } finally {
      vi.useRealTimers()
    }
  })

  it("知识库请求比超时慢：先交回空数组，不拖着调用方等它", async () => {
    vi.useFakeTimers()
    try {
      const neverResolves = new Promise<typeof items>(() => {})
      const promise = withKbSuggestionTimeout(neverResolves, 300)
      await vi.advanceTimersByTimeAsync(300)
      expect(await promise).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("notifyWhenKbSuggestionsArriveLate", () => {
  it("race 已经拿到真实结果（非空）时不重复触发回调", async () => {
    const onLate = vi.fn()
    notifyWhenKbSuggestionsArriveLate(Promise.resolve(items), items, onLate)
    await Promise.resolve()
    await Promise.resolve()
    expect(onLate).not.toHaveBeenCalled()
  })

  it("race 因超时空手而归，真实结果比超时晚到达时触发回调（哪怕晚很久）", async () => {
    let resolveKb: (value: typeof items) => void = () => {}
    const kbPromise = new Promise<typeof items>((resolve) => {
      resolveKb = resolve
    })
    const onLate = vi.fn()
    // 模拟 items() 里 withKbSuggestionTimeout 超时后拿到的空结果。
    notifyWhenKbSuggestionsArriveLate(kbPromise, [], onLate)
    expect(onLate).not.toHaveBeenCalled()

    // 真实请求这时候才慢悠悠地回来（哪怕远超 300ms 的超时窗口）。
    resolveKb(items)
    await kbPromise
    await Promise.resolve()
    expect(onLate).toHaveBeenCalledOnce()
    expect(onLate).toHaveBeenCalledWith(items)
  })

  it("race 空手而归，但真实结果本来就是空列表（不是超时，是真没有）：不触发回调", async () => {
    const onLate = vi.fn()
    notifyWhenKbSuggestionsArriveLate(Promise.resolve([]), [], onLate)
    await Promise.resolve()
    await Promise.resolve()
    expect(onLate).not.toHaveBeenCalled()
  })
})

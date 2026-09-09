import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useTypewriterReveal } from "../src/hooks/use-typewriter-reveal"

// 测试环境的 jsdom rAF 在假定时器下不一定可靠触发，统一走 setTimeout(fn, 33)
// 那条降级路径并用假定时器推进——确定性，不依赖真实 sleep。
beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe("useTypewriterReveal", () => {
  it("第一批到达的内容立即整段显示，不做任何延迟", () => {
    const { result } = renderHook(() => useTypewriterReveal("你", true, "a1"))
    expect(result.current.displayedText).toBe("你")
    expect(result.current.isRevealing).toBe(false)
  })

  it("内容继续增长时先截断显示，随后按估算速度逐步追平", async () => {
    const { result, rerender } = renderHook(
      ({ text }: { text: string }) => useTypewriterReveal(text, true, "a1"),
      { initialProps: { text: "你" } },
    )
    expect(result.current.displayedText).toBe("你")

    rerender({ text: "你好，世界" })
    // 立即渲染出来的还是截断版本——不管这批到达多少字，界面不会一次性整段贴出来。
    expect(result.current.displayedText).toBe("你")
    expect(result.current.isRevealing).toBe(true)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(result.current.displayedText).toBe("你好，世界")
    expect(result.current.isRevealing).toBe(false)
  })

  it("正常说完不需要调用方做任何事，播放会自然追平到完整内容", async () => {
    const { result, rerender } = renderHook(
      ({ text }: { text: string }) => useTypewriterReveal(text, true, "a1"),
      { initialProps: { text: "第" } },
    )
    rerender({ text: "第一段很长的回复内容" })
    expect(result.current.displayedText).not.toBe("第一段很长的回复内容")

    // 调用方这里唯一要做的就是继续把最新的 targetText 传进来（哪怕 turn 已经
    // completed），不需要额外调用任何方法。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(result.current.displayedText).toBe("第一段很长的回复内容")
    expect(result.current.isRevealing).toBe(false)
  })

  it("flushNow 立即整段显示已到达内容并停止播放", () => {
    const { result, rerender } = renderHook(
      ({ text }: { text: string }) => useTypewriterReveal(text, true, "a1"),
      { initialProps: { text: "第" } },
    )
    rerender({ text: "第一段很长的回复内容" })
    expect(result.current.displayedText).not.toBe("第一段很长的回复内容")
    expect(result.current.isRevealing).toBe(true)

    act(() => {
      result.current.flushNow()
    })
    expect(result.current.displayedText).toBe("第一段很长的回复内容")
    expect(result.current.isRevealing).toBe(false)
  })

  it("非实时直播（历史/回放）永远整段显示，不会被截断", () => {
    const longText = "很长的历史消息".repeat(10)
    const { result } = renderHook(() => useTypewriterReveal(longText, false, "h1"))
    expect(result.current.displayedText).toBe(longText)
    expect(result.current.isRevealing).toBe(false)
  })

  it("resetKey 变化时播放状态从头开始，不会带着上一段的进度导致回退闪烁", async () => {
    const { result, rerender } = renderHook(
      ({ text, key }: { text: string; key: string }) => useTypewriterReveal(text, true, key),
      { initialProps: { text: "第", key: "a1" } },
    )
    rerender({ text: "第一段很长的回复内容", key: "a1" })
    expect(result.current.displayedText).not.toBe("第一段很长的回复内容")

    // 换成一段全新的内容（比如上一个 block 已经交付完，轮到新的一段）：
    // 不会显示成"上一段截断内容"的样子，而是这段新内容自己的第一批到达。
    rerender({ text: "全新的一段内容", key: "b1" })
    expect(result.current.displayedText).toBe("全新的一段内容")
    expect(result.current.isRevealing).toBe(false)
  })

  it("多个并发的 hook 实例互不干扰，各自独立追平", async () => {
    const a = renderHook(({ text }: { text: string }) => useTypewriterReveal(text, true, "a1"), {
      initialProps: { text: "主" },
    })
    const b = renderHook(({ text }: { text: string }) => useTypewriterReveal(text, true, "b1"), {
      initialProps: { text: "子" },
    })

    a.rerender({ text: "主任务的很长一段回复内容" })
    b.rerender({ text: "子任务已完成" })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(a.result.current.displayedText).toBe("主任务的很长一段回复内容")
    expect(b.result.current.displayedText).toBe("子任务已完成")
  })

  it("标签页从后台切回可见时立即整段显示，不用等按限速慢慢追平", async () => {
    const { result, rerender } = renderHook(
      ({ text }: { text: string }) => useTypewriterReveal(text, true, "a1"),
      { initialProps: { text: "第" } },
    )
    rerender({ text: "第一段很长的回复内容" })
    expect(result.current.displayedText).not.toBe("第一段很长的回复内容")
    expect(result.current.isRevealing).toBe(true)

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    })
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
    expect(result.current.displayedText).toBe("第一段很长的回复内容")
    expect(result.current.isRevealing).toBe(false)
  })

  it("组件卸载时停止播放循环，不残留定时器", async () => {
    const { result, rerender, unmount } = renderHook(
      ({ text }: { text: string }) => useTypewriterReveal(text, true, "a1"),
      { initialProps: { text: "第" } },
    )
    rerender({ text: "第一段很长的回复内容" })
    expect(result.current.displayedText).not.toBe("第一段很长的回复内容")

    unmount()
    // 卸载之后再推进定时器不应该抛异常（没有残留的 setState 调用未包装组件）。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })
  })
})

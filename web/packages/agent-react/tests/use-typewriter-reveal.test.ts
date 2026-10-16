import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useTypewriterReveal } from "../src/hooks/use-typewriter-reveal"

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

  it("上一段内容追平之后、真正的新内容隔了很久才到达时，不会把这段新内容的显示速度拖到几乎按最低速播完——回归用例：真实长会话里工具调用/纯 reasoning 造成的静默会拉开真实到达间隔，若照单全收地拿这段间隔去估算速度，静默后紧跟着到达的最后一段内容会被算成'需要好几分钟才能读完'那么慢，表现为生成早就结束、气泡却还在慢慢吐字", () => {
    const rafQueue = new Map<number, (ts: number) => void>()
    let nextHandle = 1
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb: FrameRequestCallback) => {
        const handle = nextHandle++
        rafQueue.set(handle, cb)
        return handle
      })
    const cancelSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation((handle: number) => {
        rafQueue.delete(handle)
      })
    const fireQueuedTick = (ts: number) => {
      const [[handle, cb]] = rafQueue
      rafQueue.delete(handle)
      act(() => cb(ts))
    }

    const original = "第一段内容".repeat(40)
    const { result, rerender } = renderHook(
      ({ text }: { text: string }) => useTypewriterReveal(text, true, "a1"),
      { initialProps: { text: "第" } },
    )
    rerender({ text: original })
    expect(result.current.displayedText).not.toBe(original)

    fireQueuedTick(0)
    fireQueuedTick(599_984)
    expect(result.current.displayedText).toBe(original)
    expect(result.current.isRevealing).toBe(false)

    const tail = "尾".repeat(1500)
    act(() => {
      rerender({ text: original + tail })
    })
    fireQueuedTick(600_000)

    let ts = 600_000
    let frames = 0
    const maxFrames = 1000
    while (result.current.isRevealing && frames < maxFrames) {
      ts += 16
      fireQueuedTick(ts)
      frames += 1
    }
    expect(result.current.displayedText).toBe(original + tail)
    expect(frames).toBeLessThan(maxFrames)

    rafSpy.mockRestore()
    cancelSpy.mockRestore()
  })

  it("一次性到达一大段积压内容（比如工具调用后的收尾长文）不会被固定速度上限锁住——回归用例：真实长会话（两三万字）里追问卡片等 UI 依赖'已经追平'这个信号，按旧的固定 REVEAL_MAX_CPS 播完要两分钟左右，新内容一次到达就该按积压量加速追平，不能让积压量决定要播多久", () => {
    const rafQueue = new Map<number, (ts: number) => void>()
    let nextHandle = 1
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb: FrameRequestCallback) => {
        const handle = nextHandle++
        rafQueue.set(handle, cb)
        return handle
      })
    const cancelSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation((handle: number) => {
        rafQueue.delete(handle)
      })
    const fireQueuedTick = (ts: number) => {
      const [[handle, cb]] = rafQueue
      rafQueue.delete(handle)
      act(() => cb(ts))
    }

    const { result, rerender } = renderHook(
      ({ text }: { text: string }) => useTypewriterReveal(text, true, "a1"),
      { initialProps: { text: "第" } },
    )
    rerender({ text: "第一二三四" })
    fireQueuedTick(0)
    fireQueuedTick(16)

    const bigBurst = "尾".repeat(24000)
    act(() => {
      rerender({ text: `第一二三四${bigBurst}` })
    })

    let ts = 16
    let frames = 0
    const maxFrames = 300
    while (result.current.isRevealing && frames < maxFrames) {
      ts += 16
      fireQueuedTick(ts)
      frames += 1
    }
    expect(result.current.displayedText).toBe(`第一二三四${bigBurst}`)
    expect(frames).toBeLessThan(maxFrames)

    rafSpy.mockRestore()
    cancelSpy.mockRestore()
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

  it("到达速率快过一帧时不会反复取消重排导致彻底卡住——回归用例，真实长会话里复现过卡住不吐字、之后一次性吐一大段的问题", () => {
    const rafQueue = new Map<number, (ts: number) => void>()
    let nextHandle = 1
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb: FrameRequestCallback) => {
        const handle = nextHandle++
        rafQueue.set(handle, cb)
        return handle
      })
    const cancelSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation((handle: number) => {
        rafQueue.delete(handle)
      })

    const { result, rerender } = renderHook(
      ({ text }: { text: string }) => useTypewriterReveal(text, true, "a1"),
      { initialProps: { text: "第" } },
    )
    expect(result.current.displayedText).toBe("第")

    let text = "第"
    for (let i = 0; i < 50; i += 1) {
      text += `第${i}段`
      act(() => {
        rerender({ text })
      })
    }

    // 没有因为每次到达都取消重排——排队中的 tick 全程只有最初那一个，
    // 从没被取消过。旧代码这里会是 requestAnimationFrame 50 次、
    // cancelAnimationFrame 49 次。
    expect(rafSpy).toHaveBeenCalledTimes(1)
    expect(cancelSpy).not.toHaveBeenCalled()
    expect(result.current.displayedText).toBe("第")

    act(() => {
      const [[handle, cb]] = rafQueue
      rafQueue.delete(handle)
      cb(1000)
    })

    expect(result.current.displayedText.length).toBeGreaterThan(1)
    expect(result.current.displayedText).not.toBe("第")

    rafSpy.mockRestore()
    cancelSpy.mockRestore()
  })

  it("推进步数刚好落在 emoji 这类代理对中间时，不切出孤立的高代理项——回归用例：JS 字符串按 UTF-16 code unit 计数/切片，emoji 之类的字符占两个 code unit，整数步进的推进量没有 codepoint 边界感知，切在代理对中间会渲染出一帧损坏字符", () => {
    const rafQueue = new Map<number, (ts: number) => void>()
    let nextHandle = 1
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb: FrameRequestCallback) => {
        const handle = nextHandle++
        rafQueue.set(handle, cb)
        return handle
      })
    const cancelSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation((handle: number) => {
        rafQueue.delete(handle)
      })
    const fireQueuedTick = (ts: number) => {
      const [[handle, cb]] = rafQueue
      rafQueue.delete(handle)
      act(() => cb(ts))
    }

    const emoji = "😀"
    const { result, rerender } = renderHook(
      ({ text }: { text: string }) => useTypewriterReveal(text, true, "a1"),
      { initialProps: { text: "第" } },
    )
    rerender({ text: `第${emoji}后续文字` })

    fireQueuedTick(0)
    expect([...result.current.displayedText]).not.toContain(emoji[0])
    expect(result.current.displayedText === "第" || result.current.displayedText.includes(emoji)).toBe(true)

    let ts = 0
    for (let i = 0; i < 20 && result.current.isRevealing; i += 1) {
      ts += 16
      fireQueuedTick(ts)
    }
    expect(result.current.displayedText).toBe(`第${emoji}后续文字`)

    rafSpy.mockRestore()
    cancelSpy.mockRestore()
  })

  it("组件卸载时停止播放循环，不残留定时器", async () => {
    const { result, rerender, unmount } = renderHook(
      ({ text }: { text: string }) => useTypewriterReveal(text, true, "a1"),
      { initialProps: { text: "第" } },
    )
    rerender({ text: "第一段很长的回复内容" })
    expect(result.current.displayedText).not.toBe("第一段很长的回复内容")

    unmount()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })
  })
})

// @vitest-environment jsdom

import { type Mock, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import {
  CHUNK_LOAD_TIMEOUT_MS,
  isStaleChunkError,
  registerStaleChunkReload,
  withChunkLoadTimeout,
} from "./stale-chunk-reload"

const RELOAD_GUARD_KEY = "blade:stale-chunk-reload-at"

let reload: Mock

beforeAll(() => {
  registerStaleChunkReload()
})

beforeEach(() => {
  window.sessionStorage.clear()
  reload = vi.fn()
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...window.location, reload },
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

function dispatchPreloadError() {
  const event = new Event("vite:preloadError", { cancelable: true })
  window.dispatchEvent(event)
  return event
}

describe("发版后旧标签页的 chunk 加载失败", () => {
  it("首次失败刷新一次，并阻止默认行为（不再重复抛错）", () => {
    const event = dispatchPreloadError()

    expect(reload).toHaveBeenCalledTimes(1)
    expect(event.defaultPrevented).toBe(true)
  })

  it("防抖窗口内的再次失败不刷新，也不能吞掉错误", () => {
    dispatchPreloadError()
    reload.mockClear()

    // 真正持续的 404（不是发版）会走到这里：刷新被防抖挡住，
    // 此时必须让错误照常冒泡，交给 AppCrashBoundary 出崩溃页。
    const second = dispatchPreloadError()

    expect(reload).not.toHaveBeenCalled()
    expect(second.defaultPrevented).toBe(false)
  })

  it("防抖窗口过后可以再刷新一次", () => {
    dispatchPreloadError()
    reload.mockClear()
    window.sessionStorage.setItem(RELOAD_GUARD_KEY, String(Date.now() - 60_000))

    const event = dispatchPreloadError()

    expect(reload).toHaveBeenCalledTimes(1)
    expect(event.defaultPrevented).toBe(true)
  })
})

describe("chunk 加载的上界", () => {
  it("请求永不 settle 时按加载失败处理，且可被识别为重试/刷新信号", async () => {
    vi.useFakeTimers()
    try {
      const hung = new Promise<never>(() => {})
      const raced = withChunkLoadTimeout(hung, "/scheduled")
      const settled = expect(raced).rejects.toSatisfy(isStaleChunkError)

      await vi.advanceTimersByTimeAsync(CHUNK_LOAD_TIMEOUT_MS)

      await settled
    } finally {
      vi.useRealTimers()
    }
  })

  it("正常加载不受超时影响", async () => {
    vi.useFakeTimers()
    try {
      const raced = withChunkLoadTimeout(Promise.resolve("ok"), "/scheduled")
      await vi.advanceTimersByTimeAsync(CHUNK_LOAD_TIMEOUT_MS * 2)
      await expect(raced).resolves.toBe("ok")
    } finally {
      vi.useRealTimers()
    }
  })
})

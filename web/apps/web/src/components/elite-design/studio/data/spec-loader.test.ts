import { describe, expect, it, vi } from "vitest"
import { createSpecLoader, isSpecFileChange } from "./spec-loader"

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

describe("createSpecLoader", () => {
  it("在途时再触发只在结束后补跑一次，且同一时刻只有一个请求", async () => {
    const pending: Array<ReturnType<typeof deferred<{ v: number } | null>>> = []
    const load = vi.fn(() => {
      const d = deferred<{ v: number } | null>()
      pending.push(d)
      return d.promise
    })
    const onChange = vi.fn()
    const loader = createSpecLoader({ load, onChange, timeoutMs: 1000 })

    loader.run()
    loader.run()
    loader.run()
    expect(load).toHaveBeenCalledTimes(1)

    pending[0].resolve({ v: 1 })
    await flush()
    expect(load).toHaveBeenCalledTimes(2)
    pending[1].resolve({ v: 2 })
    await flush()
    expect(load).toHaveBeenCalledTimes(2)
    expect(onChange.mock.calls.map(([spec]) => spec.v)).toEqual([1, 2])
  })

  it("内容不变不重复渲染，失败不覆盖最近一次成功", async () => {
    const results: Array<{ v: number } | null> = [{ v: 1 }, null, { v: 1 }, { v: 3 }]
    const onChange = vi.fn()
    const loader = createSpecLoader({
      load: async () => results.shift() ?? null,
      onChange,
      timeoutMs: 1000,
    })
    for (let i = 0; i < 4; i++) {
      loader.run()
      await flush()
    }
    expect(onChange.mock.calls.map(([spec]) => spec.v)).toEqual([1, 3])
  })

  it("超时会中止本轮，之后的触发仍能继续加载", async () => {
    vi.useFakeTimers()
    try {
      let calls = 0
      const onChange = vi.fn()
      const loader = createSpecLoader({
        load: (signal) => {
          calls += 1
          if (calls === 1) {
            return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))))
          }
          return Promise.resolve({ v: calls })
        },
        onChange,
        timeoutMs: 100,
      })
      loader.run()
      await vi.advanceTimersByTimeAsync(100)
      loader.run()
      await vi.advanceTimersByTimeAsync(0)
      expect(onChange).toHaveBeenCalledWith({ v: 2 })
    } finally {
      vi.useRealTimers()
    }
  })

  it("dispose 后到达的结果不再渲染", async () => {
    const d = deferred<{ v: number } | null>()
    const onChange = vi.fn()
    const loader = createSpecLoader({ load: () => d.promise, onChange, timeoutMs: 1000 })
    loader.run()
    loader.dispose()
    d.resolve({ v: 1 })
    await flush()
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe("isSpecFileChange", () => {
  it.each([
    [undefined, true],
    ["product-spec/spec.json", true],
    ["/workspace/sess/product-spec/screens/a.html", true],
    ["src/app.tsx", false],
    ["product-specs/x.json", false],
  ])("%s -> %s", (path, expected) => {
    expect(isSpecFileChange(path)).toBe(expected)
  })

  it("从未成功时有限次重试，成功后不再重试", async () => {
    vi.useFakeTimers()
    try {
      const results: Array<{ v: number } | null> = [null, null, { v: 1 }]
      const load = vi.fn(async () => results.shift() ?? null)
      const onChange = vi.fn()
      const loader = createSpecLoader({ load, onChange, timeoutMs: 1000, retryDelaysMs: [100, 200, 400] })
      loader.run()
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(100)
      await vi.advanceTimersByTimeAsync(200)
      expect(load).toHaveBeenCalledTimes(3)
      expect(onChange).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1000)
      expect(load).toHaveBeenCalledTimes(3)
      loader.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it("一直拿不到 spec 时重试次数用完即停", async () => {
    vi.useFakeTimers()
    try {
      const load = vi.fn(async () => null)
      const loader = createSpecLoader({ load, onChange: vi.fn(), timeoutMs: 1000, retryDelaysMs: [100, 200] })
      loader.run()
      await vi.advanceTimersByTimeAsync(5000)
      expect(load).toHaveBeenCalledTimes(3)
      loader.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it("残缺结果先渲染，并在重试拿到完整结果后停止重试", async () => {
    vi.useFakeTimers()
    try {
      const results = [{ v: 1, complete: false }, { v: 2, complete: true }]
      const load = vi.fn(async () => results.shift() ?? null)
      const onChange = vi.fn()
      const loader = createSpecLoader({
        load,
        onChange,
        timeoutMs: 1000,
        retryDelaysMs: [100, 200],
        isComplete: (spec) => spec.complete,
      })
      loader.run()
      await vi.advanceTimersByTimeAsync(0)
      expect(onChange.mock.calls.map(([spec]) => spec.v)).toEqual([1])
      await vi.advanceTimersByTimeAsync(100)
      expect(onChange.mock.calls.map(([spec]) => spec.v)).toEqual([1, 2])
      await vi.advanceTimersByTimeAsync(1000)
      expect(load).toHaveBeenCalledTimes(2)
      loader.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it("事件先拿到完整结果时取消已排上的重试", async () => {
    vi.useFakeTimers()
    try {
      const results: Array<{ v: number } | null> = [null, { v: 1 }]
      const load = vi.fn(async () => results.shift() ?? null)
      const loader = createSpecLoader({ load, onChange: vi.fn(), timeoutMs: 1000, retryDelaysMs: [100] })
      loader.run()
      await vi.advanceTimersByTimeAsync(0)
      loader.run()
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(500)
      expect(load).toHaveBeenCalledTimes(2)
      loader.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

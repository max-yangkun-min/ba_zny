import { afterEach, describe, expect, it, vi } from "vitest"
import { CommandRegistry } from "../src/commands/registry"

describe("CommandRegistry", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("注册后 dispatch 直接分发 payload 与 meta", () => {
    const registry = new CommandRegistry()
    const handler = vi.fn()
    registry.onCommand("map.highlight", handler)

    registry.dispatch("map.highlight", { id: 42 }, { toolCallId: "tc1" })

    expect(handler).toHaveBeenCalledTimes(1)
    expect(handler).toHaveBeenCalledWith({ id: 42 }, { toolCallId: "tc1" })
  })

  it("meta 缺省时补空对象", () => {
    const registry = new CommandRegistry()
    const handler = vi.fn()
    registry.onCommand("a", handler)
    registry.dispatch("a", "p")
    expect(handler).toHaveBeenCalledWith("p", {})
  })

  it("注册前到达的指令被缓冲，注册时按序补投", () => {
    const registry = new CommandRegistry()
    registry.dispatch("map.highlight", { seq: 1 })
    registry.dispatch("map.highlight", { seq: 2 })

    const handler = vi.fn()
    registry.onCommand("map.highlight", handler)

    expect(handler).toHaveBeenCalledTimes(2)
    expect(handler.mock.calls.map(([payload]) => payload)).toEqual([{ seq: 1 }, { seq: 2 }])

    // 补投后缓冲清空：第二个 handler 不再收到旧指令
    const late = vi.fn()
    registry.onCommand("map.highlight", late)
    expect(late).not.toHaveBeenCalled()
  })

  it("不同 action 的缓冲互不干扰", () => {
    const registry = new CommandRegistry()
    registry.dispatch("a", 1)
    registry.dispatch("b", 2)

    const handlerA = vi.fn()
    registry.onCommand("a", handlerA)
    expect(handlerA).toHaveBeenCalledTimes(1)
    expect(handlerA).toHaveBeenCalledWith(1, {})
  })

  it("缓冲超过 20 条时丢最旧的并 console.warn 告警", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const registry = new CommandRegistry()
    for (let i = 1; i <= 22; i += 1) {
      registry.dispatch("noisy", { seq: i })
    }
    expect(warn).toHaveBeenCalledTimes(2)
    expect(String(warn.mock.calls[0][0])).toContain("noisy")

    const handler = vi.fn()
    registry.onCommand("noisy", handler)
    expect(handler).toHaveBeenCalledTimes(20)
    // 最旧的 seq 1、2 被丢弃，保留 3..22
    expect(handler.mock.calls[0][0]).toEqual({ seq: 3 })
    expect(handler.mock.calls.at(-1)?.[0]).toEqual({ seq: 22 })
  })

  it("handler 抛异常只告警，不中断其余 handler", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const registry = new CommandRegistry()
    const bad = vi.fn(() => {
      throw new Error("boom")
    })
    const good = vi.fn()
    registry.onCommand("x", bad)
    registry.onCommand("x", good)

    expect(() => registry.dispatch("x", "payload")).not.toThrow()
    expect(bad).toHaveBeenCalledTimes(1)
    expect(good).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it("补投时 handler 抛异常同样只告警", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const registry = new CommandRegistry()
    registry.dispatch("x", 1)
    expect(() =>
      registry.onCommand("x", () => {
        throw new Error("boom")
      }),
    ).not.toThrow()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it("取消注册后指令重新进入缓冲", () => {
    const registry = new CommandRegistry()
    const handler = vi.fn()
    const off = registry.onCommand("a", handler)
    off()

    registry.dispatch("a", "after-off")
    expect(handler).not.toHaveBeenCalled()

    const next = vi.fn()
    registry.onCommand("a", next)
    expect(next).toHaveBeenCalledWith("after-off", {})
  })

  it("clear() 清空 handler 与缓冲", () => {
    const registry = new CommandRegistry()
    const handler = vi.fn()
    registry.onCommand("a", handler)
    registry.dispatch("b", 1)
    registry.clear()

    registry.dispatch("a", 2)
    expect(handler).not.toHaveBeenCalled()

    const handlerB = vi.fn()
    registry.onCommand("b", handlerB)
    expect(handlerB).not.toHaveBeenCalled()
  })
})

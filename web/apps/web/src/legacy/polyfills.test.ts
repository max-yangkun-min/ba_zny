import { afterEach, describe, expect, it, vi } from "vitest"

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

describe("legacy polyfills", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis.crypto, "randomUUID")

  afterEach(() => {
    if (original) Object.defineProperty(globalThis.crypto, "randomUUID", original)
    vi.resetModules()
  })

  it("crypto.randomUUID 缺失时补上合法的 v4 UUID", async () => {
    // 老内核（以及内网 http 部署下的非安全上下文）没有 randomUUID。
    Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true, writable: true })
    await import("./polyfills")
    const first = globalThis.crypto.randomUUID()
    expect(first).toMatch(UUID_V4)
    expect(globalThis.crypto.randomUUID()).not.toBe(first)
  })

  it("原生实现存在时不覆盖", async () => {
    const native = vi.fn(() => "00000000-0000-4000-8000-000000000000" as const)
    Object.defineProperty(globalThis.crypto, "randomUUID", { value: native, configurable: true, writable: true })
    await import("./polyfills")
    expect(globalThis.crypto.randomUUID).toBe(native)
  })
})

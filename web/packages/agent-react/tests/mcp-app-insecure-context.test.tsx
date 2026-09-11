import { cleanup, render, waitFor } from "@testing-library/react"
import type { BladeClient } from "@blade-hq/agent-client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { McpAppCard } from "../src/components/McpAppCard"
import { randomId } from "../src/lib/random-id"

const bridges = vi.hoisted(() => [] as { oncalltool?: unknown }[])
vi.mock("@modelcontextprotocol/ext-apps/app-bridge", () => ({
  AppBridge: class {
    constructor() {
      bridges.push(this as unknown as (typeof bridges)[number])
    }
    connect = vi.fn().mockResolvedValue(undefined)
    close = vi.fn().mockResolvedValue(undefined)
  },
  PostMessageTransport: class {},
}))

beforeEach(() => {
  bridges.length = 0
  for (const name of ["show", "showModal", "close"]) {
    Object.defineProperty(HTMLDialogElement.prototype, name, { configurable: true, value: vi.fn() })
  }
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

it("没有 crypto.randomUUID 时仍生成 UUID v4", () => {
  // http://<host>:<port> 下 Web Crypto 只有 getRandomValues，没有 randomUUID
  vi.stubGlobal("crypto", {
    getRandomValues: (array: Uint8Array) => {
      array.fill(7)
      return array
    },
  })
  expect(randomId()).toMatch(UUID_V4)
})

it("完全没有 Web Crypto 时也不抛异常", () => {
  vi.stubGlobal("crypto", undefined)
  expect(randomId().length).toBeGreaterThan(0)
})

it("http 部署（非安全上下文）也能挂载卡片并接上工具回调", async () => {
  vi.stubGlobal("crypto", {
    getRandomValues: (array: Uint8Array) => {
      array.fill(3)
      return array
    },
  })
  const sessions = {
    getMcpApp: vi.fn().mockResolvedValue({ html: "<p>App</p>", resourceMeta: {}, plugin: "test" }),
    getMcpAppContext: vi.fn(async () => null),
  }
  render(<McpAppCard sessionId="s1" sourceId="card" client={{ sessions } as unknown as BladeClient} />)

  // 修复前这里会抛 TypeError，start() 被 catch 掉，卡片只会显示错误态。
  await waitFor(() => expect(bridges[0]?.oncalltool).toBeTypeOf("function"))
  expect(sessions.getMcpApp).toHaveBeenCalled()
})

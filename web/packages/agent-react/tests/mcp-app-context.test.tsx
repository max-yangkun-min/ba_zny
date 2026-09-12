import { cleanup, render, waitFor } from "@testing-library/react"
import { BladeApiError, type BladeClient } from "@blade-hq/agent-client"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { McpAppCard } from "../src/components/McpAppCard"

type Update = (params: { content?: { type: "text"; text: string }[]; structuredContent?: Record<string, unknown> }, extra: { mcpReq: { id: number } }) => Promise<unknown>
const bridges = vi.hoisted(() => [] as { onupdatemodelcontext: Update }[])
vi.mock("@modelcontextprotocol/ext-apps/app-bridge", () => ({
  AppBridge: class {
    constructor() { bridges.push(this as unknown as typeof bridges[number]) }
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
afterEach(cleanup)

async function mount() {
  let revision: string | null = null
  let saved = ""
  const sessions = {
    getMcpApp: vi.fn().mockResolvedValue({ html: "<p>App</p>", resourceMeta: {}, plugin: "test" }),
    getMcpAppContext: vi.fn(async () => revision ? { revision } : null),
    updateMcpAppContext: vi.fn(async (_session: string, _source: string, body: { expected_revision: string | null; content: string }) => {
      if (body.expected_revision !== revision) throw new BladeApiError(new Response(null, { status: 409 }))
      saved = body.content
      revision = saved
      return { revision }
    }),
  }
  const view = render(<McpAppCard sessionId="s1" sourceId="card" client={{ sessions } as unknown as BladeClient} />)
  await waitFor(() => expect(bridges[0]?.onupdatemodelcontext).toBeTypeOf("function"))
  return { sessions, view, saved: () => saved, update: bridges[0]!.onupdatemodelcontext }
}

it("连续更新按接收顺序提交，不让较早请求覆盖较新状态", async () => {
  const { sessions, saved, update } = await mount()
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const submit = sessions.updateMcpAppContext.getMockImplementation()!
  sessions.updateMcpAppContext.mockImplementationOnce(async (...args) => {
    await gate
    return submit(...args)
  })
  const first = update({ content: [{ type: "text", text: "first" }] }, { mcpReq: { id: 1 } })
  await waitFor(() => expect(sessions.updateMcpAppContext).toHaveBeenCalledTimes(1))
  const second = update({ content: [{ type: "text", text: "second" }] }, { mcpReq: { id: 2 } })
  // Drain the second request's immediately resolved reads without releasing the first.
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  release()
  await Promise.all([first, second])
  expect(saved()).toBe("second")
})

it("保留同一次更新中的文本和结构化内容", async () => {
  const { saved, update } = await mount()
  await update({ content: [{ type: "text", text: "selected" }], structuredContent: { ids: [42] } }, { mcpReq: { id: 1 } })
  expect(saved()).toContain("selected")
  expect(saved()).toContain('"ids":[42]')
})

it("一次更新失败不会阻塞后续状态", async () => {
  const { sessions, saved, update } = await mount()
  sessions.updateMcpAppContext.mockRejectedValueOnce(new Error("offline"))
  const first = update({ content: [{ type: "text", text: "first" }] }, { mcpReq: { id: 1 } })
  const failed = expect(first).rejects.toThrow("offline")
  const second = update({ content: [{ type: "text", text: "second" }] }, { mcpReq: { id: 2 } })
  await failed
  await second
  expect(saved()).toBe("second")
})

it("卡片卸载后不提交排队中的更新", async () => {
  const { sessions, view, update } = await mount()
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const submit = sessions.updateMcpAppContext.getMockImplementation()!
  sessions.updateMcpAppContext.mockImplementationOnce(async (...args) => {
    await gate
    return submit(...args)
  })
  const first = update({ content: [{ type: "text", text: "first" }] }, { mcpReq: { id: 1 } })
  await waitFor(() => expect(sessions.updateMcpAppContext).toHaveBeenCalledTimes(1))
  const second = update({ content: [{ type: "text", text: "second" }] }, { mcpReq: { id: 2 } })
  const cancelled = expect(second).rejects.toThrow("应用已关闭")
  view.unmount()
  release()
  await first
  await cancelled
  expect(sessions.updateMcpAppContext).toHaveBeenCalledTimes(1)
})

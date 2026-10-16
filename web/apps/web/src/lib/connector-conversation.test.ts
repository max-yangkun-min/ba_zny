import { beforeEach, expect, it, vi } from "vitest"
const actions = vi.hoisted(() => ({ startGeneration: vi.fn(), registerCreatedSession: vi.fn() }))
vi.mock("@/agent", () => ({ getBootstrappedClient: () => ({ connectors: actions }), registerCreatedSession: actions.registerCreatedSession }))
import { startConnectorConversation } from "./connector-conversation"
beforeEach(() => vi.clearAllMocks())
it("Web 只适配 SDK 启动回调，先登记会话再导航", async () => {
  const open = vi.fn()
  const connector = { name: "connector.personal.crm", display_name: "客户" }
  actions.startGeneration.mockImplementation(async ({ connector: target, initiator, onCreated }) => {
    expect(target).toBe(connector)
    expect(initiator).toBe("ui")
    onCreated({ session_id: "creator", intent: "修改客户" })
    return { session_id: "creator", sent: true }
  })
  expect(await startConnectorConversation(connector, open)).toBe(true)
  expect(actions.registerCreatedSession).toHaveBeenCalledWith(expect.objectContaining({ id: "creator", intent: "修改客户" }))
  expect(open).toHaveBeenCalledWith("creator")
  expect(actions.registerCreatedSession.mock.invocationCallOrder[0]).toBeLessThan(open.mock.invocationCallOrder[0])
})

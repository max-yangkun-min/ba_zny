import { BladeApiError } from "@blade-hq/agent-client"
import { beforeEach, expect, it, vi } from "vitest"
import { resolveTaskNotificationTarget } from "./task-notification-target"

const { getSession, listGroups, json } = vi.hoisted(() => ({ getSession: vi.fn(), listGroups: vi.fn(), json: vi.fn() }))
vi.mock("../api/client", () => ({ getClient: () => ({ sessions: { getSession }, chatGroups: { list: listGroups }, json }) }))

beforeEach(() => vi.resetAllMocks())

it.each(["sdk", "unknown"])("应用归属 %s 不生成 BA 提醒目标", async (initiator) => {
  getSession.mockResolvedValue({ id: "pa", intent: "个人助手", initiator, solution_id: "general_chat", status: "completed" })
  expect(await resolveTaskNotificationTarget("pa")).toBeNull()
  expect(getSession).toHaveBeenCalledWith("pa")
  expect(json).not.toHaveBeenCalled()
})

it.each([
  ["general_chat", "/chat/s1"],
  ["acme/legal", "/sol/acme%2Flegal/sess/s1"],
  [null, null],
])("无缓存时按服务端 Solution %s 解析目标", async (solution_id, path) => {
  getSession.mockResolvedValue({ id: "s1", intent: "合同审阅", initiator: "ui", solution_id })
  expect(await resolveTaskNotificationTarget("s1")).toEqual(path ? { title: "合同审阅", path } : null)
})

it("软件开发任务回到服务端关联项目", async () => {
  getSession.mockResolvedValue({ id: "s1", intent: "开发", initiator: null, solution_id: "app-dev" })
  json.mockResolvedValue({ id: 42 })
  expect(await resolveTaskNotificationTarget("s1")).toEqual({ title: "开发", path: "/p/42/chat/s1" })
  expect(json).toHaveBeenCalledWith("GET", "/api/agent-board/sessions/s1/board-project")
})

it("尚未创建项目的开发对话仍留在 Solution 内，权限或网络错误不降级到普通 chat", async () => {
  getSession.mockResolvedValue({ id: "s1", initiator: "ui", solution_id: "app-dev" })
  json.mockRejectedValue(new BladeApiError(new Response(null, { status: 404 }), "missing"))
  expect(await resolveTaskNotificationTarget("s1")).toEqual({ title: "会话", path: "/sol/app-dev/sess/s1" })
  json.mockRejectedValue(new BladeApiError(new Response(null, { status: 403 }), "denied"))
  await expect(resolveTaskNotificationTarget("s1")).rejects.toThrow()
})

it("SDK 分组拥有的 PA 普通交互会话同样留给所属应用", async () => {
  getSession.mockResolvedValue({ id: "pa-main", initiator: "ui", chat_group_id: "pa-group", solution_id: "personal-agent" })
  listGroups.mockResolvedValue([{ id: "pa-group", initiator: "sdk" }])
  expect(await resolveTaskNotificationTarget("pa-main")).toBeNull()
  listGroups.mockResolvedValue([{ id: "pa-group", initiator: "ui" }])
  expect(await resolveTaskNotificationTarget("pa-main")).toEqual({ title: "会话", path: "/sol/personal-agent/sess/pa-main" })
})


it("提醒标题使用展示名称，不泄露个人助手的内部 ID", async () => {
  getSession.mockResolvedValue({ id: "s1", intent: "personal-agent:private-id 我的助手", initiator: "ui", solution_id: "general_chat" })
  expect(await resolveTaskNotificationTarget("s1")).toEqual({ title: "我的助手", path: "/chat/s1" })
})

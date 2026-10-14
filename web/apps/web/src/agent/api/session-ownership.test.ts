import { beforeEach, expect, it, vi } from "vitest"
import * as sessions from "./sessions"
import { createProjectConversation } from "@/lib/project-conversation"

const { create, register } = vi.hoisted(() => ({ create: vi.fn(), register: vi.fn() }))
vi.mock("./client", () => ({ getClient: () => ({ sessions: { createSessionWithRequest: create } }), apiFetch: vi.fn() }))
vi.mock("@/agent", async () => ({ sessionsApi: await import("./sessions"), apiFetchResponse: register }))

beforeEach(() => {
  vi.clearAllMocks()
  create.mockResolvedValue({ session_id: "s1" })
  register.mockResolvedValue({ ok: true })
})

it("两种内置 Web 创建入口都声明 ui，不能被 SDK 默认值归为外部应用", async () => {
  await sessions.createSession("月度报表")
  await sessions.createSessionWithRequest({ solution_id: "legal" })
  expect(create.mock.calls.map(([request]) => request.initiator)).toEqual(["ui", "ui"])
})

it("软件工厂创建项目对话经过同一归属封装", async () => {
  expect(await createProjectConversation(42, "")).toBe("s1")
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ solution_id: "app-dev", initiator: "ui" }))
  expect(register).toHaveBeenCalledWith("/api/agent-board/projects/42/sessions", expect.anything())
})

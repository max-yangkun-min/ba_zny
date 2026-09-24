import { describe, expect, it } from "vitest"
import { shouldReconcileSessions } from "./session-list-route"

describe("会话列表路由对账", () => {
  it.each([
    ["/chat", "/chat/session-1", false],
    ["/chat/session-1", "/memories", true],
    ["/chat", "/memories", true],
    ["/admin", "/memories", true],
    ["/chat/session-1", "/admin", false],
    ["/memories", "/memories/next", false],
  ])("%s → %s 对账为 %s", (from, to, expected) => {
    expect(shouldReconcileSessions(from, to)).toBe(expected)
  })
})

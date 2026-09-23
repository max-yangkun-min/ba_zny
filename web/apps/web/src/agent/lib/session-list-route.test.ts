import { describe, expect, it } from "vitest"
import { shouldReconcileSessions } from "./session-list-route"

describe("会话列表路由对账", () => {
  it.each([
    ["/chat", "/chat/session-1", false],
    ["/chat/session-1", "/ship-attack", true],
    ["/chat", "/ship-attack", true],
    ["/admin", "/ship-attack", true],
    ["/chat/session-1", "/admin", false],
    ["/ship-attack", "/ship-attack/next", false],
  ])("%s → %s 对账为 %s", (from, to, expected) => {
    expect(shouldReconcileSessions(from, to)).toBe(expected)
  })
})

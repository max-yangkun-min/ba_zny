import { expect, it } from "vitest"
import type { SessionInfo } from "@/agent"
import { splitMiniappSessions } from "./miniapp-session-groups"

it("groups only open apps and orders their sessions by activity", () => {
  const item = (id: string, updated_at: string, pack?: string): SessionInfo => ({
    id, intent: id, created_at: updated_at, status: "completed", updated_at, pack,
  })
  const one = item("older", "2026-11-01T00:00:00Z", "notes")
  const two = item("recent", "2026-11-02T00:00:00Z", "notes")
  const regular = item("chat", "2026-11-01T00:00:00Z")
  const hidden = item("hidden", "2026-11-01T00:00:00Z", "hidden")
  const closed = item("closed", "2026-11-01T00:00:00Z", "closed")
  const app = { name: "notes", title: "笔记", hidden_by_me: false }
  const items = [one, closed, regular, hidden, two]
  expect(splitMiniappSessions(items, [app, { name: "hidden", title: "隐藏", hidden_by_me: true }])).toEqual({
    regular: [regular], miniappGroups: [{ app, sessions: [two, one] }],
  })
  expect(splitMiniappSessions(items, [])).toEqual({ regular: [regular], miniappGroups: [] })
})

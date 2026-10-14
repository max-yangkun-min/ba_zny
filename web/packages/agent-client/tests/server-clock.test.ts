import { describe, expect, it, vi } from "vitest"
import { getServerTime, syncServerTime } from "../src/server-clock"

describe("server clock", () => {
  it.each([-300_000, 300_000])("ignores browser wall clock offset %i", (offset) => {
    const client = {}
    const serverTime = Date.parse("2026-10-14T10:00:00Z")
    vi.spyOn(Date, "now").mockReturnValue(serverTime + offset)
    syncServerTime(client, new Date(serverTime).toISOString(), 100)
    expect(getServerTime(client, 1100)).toBe(serverTime + 1000)
    syncServerTime(client, new Date(serverTime + 1000).toISOString(), 1100)
    expect(getServerTime(client, 2100)).toBe(serverTime + 2000)
    vi.restoreAllMocks()
  })

  it("keeps clients independent and ignores unavailable timestamps", () => {
    const first = {}
    const second = {}
    expect(getServerTime(first, 0)).toBeNull()
    syncServerTime(first, "2026-10-14T10:00:00Z", 0)
    syncServerTime(first, "invalid", 100)
    expect(getServerTime(first, 1000)).toBe(Date.parse("2026-10-14T10:00:01Z"))
    expect(getServerTime(second, 1000)).toBeNull()
  })
})

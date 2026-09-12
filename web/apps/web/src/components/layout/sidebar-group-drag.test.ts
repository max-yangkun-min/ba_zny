import { describe, expect, it, vi } from "vitest"
import {
  GROUP_EXPANDED_STORAGE_KEY,
  readExpandedGroupIds,
  writeExpandedGroupIds,
} from "./sidebar-group-drag"

describe("sidebar group expansion persistence", () => {
  it("restores valid group IDs and ignores invalid values", () => {
    const storage = {
      getItem: vi.fn(() => JSON.stringify(["group-1", 2, null, "group-2"])),
    }

    expect([...readExpandedGroupIds(storage)]).toEqual(["group-1", "group-2"])
  })

  it("falls back to a collapsed list when storage is malformed", () => {
    expect(readExpandedGroupIds({ getItem: () => "{" }).size).toBe(0)
  })

  it("treats unavailable browser storage as an empty, best-effort preference", () => {
    expect(readExpandedGroupIds(undefined)).toEqual(new Set())
    expect(() => writeExpandedGroupIds(undefined, new Set(["group-1"]))).not.toThrow()
  })

  it("saves the expanded group IDs", () => {
    const setItem = vi.fn()
    writeExpandedGroupIds({ setItem }, new Set(["group-1", "group-2"]))
    expect(setItem).toHaveBeenCalledWith(
      GROUP_EXPANDED_STORAGE_KEY,
      JSON.stringify(["group-1", "group-2"]),
    )
  })
})

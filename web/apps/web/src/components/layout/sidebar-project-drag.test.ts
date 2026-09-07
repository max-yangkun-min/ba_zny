import { describe, expect, it, vi } from "vitest"
import {
  PROJECT_EXPANDED_STORAGE_KEY,
  readExpandedProjectIds,
  writeExpandedProjectIds,
} from "./sidebar-project-drag"

describe("sidebar project expansion persistence", () => {
  it("restores valid project IDs and ignores invalid values", () => {
    const storage = {
      getItem: vi.fn(() => JSON.stringify(["project-1", 2, null, "project-2"])),
    }

    expect([...readExpandedProjectIds(storage)]).toEqual(["project-1", "project-2"])
  })

  it("falls back to a collapsed list when storage is malformed", () => {
    expect(readExpandedProjectIds({ getItem: () => "{" }).size).toBe(0)
  })

  it("treats unavailable browser storage as an empty, best-effort preference", () => {
    expect(readExpandedProjectIds(undefined)).toEqual(new Set())
    expect(() => writeExpandedProjectIds(undefined, new Set(["project-1"]))).not.toThrow()
  })

  it("saves the expanded project IDs", () => {
    const setItem = vi.fn()
    writeExpandedProjectIds({ setItem }, new Set(["project-1", "project-2"]))
    expect(setItem).toHaveBeenCalledWith(
      PROJECT_EXPANDED_STORAGE_KEY,
      JSON.stringify(["project-1", "project-2"]),
    )
  })
})

import { describe, expect, it } from "vitest"

import {
  FILE_PANEL_AUTO_OPEN_THRESHOLD,
  decideFilePanelLayout,
  shouldHandleWorkspaceChange,
} from "../src/components/layout/session-layout-policy"
import { resolveNavTabs } from "../src/lib/nav-tabs"

const MANY_FILES = FILE_PANEL_AUTO_OPEN_THRESHOLD + 1

describe("decideFilePanelLayout", () => {
  const base = { userAdjustedFiles: false } as const

  it("collapses files when entering an empty session or after the file check fails", () => {
    for (const fileState of ["empty", "error"] as const) {
      expect(
        decideFilePanelLayout({ ...base, fileState, fileCount: 0, trigger: "enter-session" }),
      ).toBe("collapsed")
    }
  })

  it("keeps files closed for a small delivery (at or below the threshold)", () => {
    for (const fileCount of [1, FILE_PANEL_AUTO_OPEN_THRESHOLD]) {
      expect(
        decideFilePanelLayout({ ...base, fileState: "present", fileCount, trigger: "enter-session" }),
      ).toBe("collapsed")
    }
  })

  it("opens files when entering a session or streaming past the threshold", () => {
    for (const trigger of ["enter-session", "files-changed"] as const) {
      expect(
        decideFilePanelLayout({ ...base, fileState: "present", fileCount: MANY_FILES, trigger }),
      ).toBe("expanded")
    }
  })

  it("leaves files alone when new files stay below the threshold mid-session", () => {
    expect(
      decideFilePanelLayout({ ...base, fileState: "present", fileCount: 1, trigger: "files-changed" }),
    ).toBe("preserve")
  })

  it("preserves files after the user changes them or while the file check is loading", () => {
    expect(
      decideFilePanelLayout({
        fileState: "present",
        fileCount: MANY_FILES,
        trigger: "files-changed",
        userAdjustedFiles: true,
      }),
    ).toBe("preserve")
    expect(
      decideFilePanelLayout({ ...base, fileState: "loading", fileCount: 0, trigger: "enter-session" }),
    ).toBe("preserve")
  })
})

describe("shouldHandleWorkspaceChange", () => {
  it("accepts file changes for the active session until the panel auto-opened once", () => {
    expect(
      shouldHandleWorkspaceChange({
        activeSessionId: "session-a",
        changedSessionId: "session-a",
        autoOpenHandled: false,
      }),
    ).toBe(true)
    expect(
      shouldHandleWorkspaceChange({
        activeSessionId: "session-a",
        changedSessionId: "session-b",
        autoOpenHandled: false,
      }),
    ).toBe(false)
    expect(
      shouldHandleWorkspaceChange({
        activeSessionId: "session-a",
        changedSessionId: "session-a",
        autoOpenHandled: true,
      }),
    ).toBe(false)
  })
})

describe("默认导航页签", () => {
  it("无配置时高频入口保持可用且有名称", () => {
    const tabs = resolveNavTabs([])
    expect(tabs.map((tab) => tab.id)).toEqual([
      "skills",
      "knowledge",
      "apps",
      "factory",
      "scheduled",
    ])
    expect(tabs.every((tab) => tab.name.length > 0)).toBe(true)
  })
})

import { describe, expect, it } from "vitest"

import {
  FILE_PANEL_AUTO_OPEN_THRESHOLD,
  decideSessionLayout,
  shouldHandleWorkspaceChange,
} from "../src/components/layout/session-layout-policy"
import { SIDEBAR_RAIL_ACTIONS } from "../src/components/layout/sidebar-rail-actions"

const MANY_FILES = FILE_PANEL_AUTO_OPEN_THRESHOLD + 1

describe("decideSessionLayout", () => {
  it("keeps the sidebar open and files closed for a wide empty session", () => {
    expect(
      decideSessionLayout({
        viewport: "wide",
        fileState: "empty",
        fileCount: 0,
        trigger: "enter-session",
        userAdjustedSidebar: false,
        userAdjustedFiles: false,
      }),
    ).toEqual({ sidebar: "expanded", files: "collapsed" })
  })

  it("keeps files closed for a small delivery (at or below the threshold)", () => {
    for (const fileCount of [1, FILE_PANEL_AUTO_OPEN_THRESHOLD]) {
      expect(
        decideSessionLayout({
          viewport: "wide",
          fileState: "present",
          fileCount,
          trigger: "enter-session",
          userAdjustedSidebar: false,
          userAdjustedFiles: false,
        }),
      ).toEqual({ sidebar: "expanded", files: "collapsed" })
    }
  })

  it("opens files when entering a session with many files", () => {
    expect(
      decideSessionLayout({
        viewport: "wide",
        fileState: "present",
        fileCount: MANY_FILES,
        trigger: "enter-session",
        userAdjustedSidebar: false,
        userAdjustedFiles: false,
      }),
    ).toEqual({ sidebar: "expanded", files: "expanded" })
  })

  it("uses the rail and opens files for a narrow session with many files", () => {
    expect(
      decideSessionLayout({
        viewport: "narrow",
        fileState: "present",
        fileCount: MANY_FILES,
        trigger: "enter-session",
        userAdjustedSidebar: false,
        userAdjustedFiles: false,
      }),
    ).toEqual({ sidebar: "rail", files: "expanded" })
  })

  it("keeps the sidebar open for a narrow session below the threshold", () => {
    expect(
      decideSessionLayout({
        viewport: "narrow",
        fileState: "present",
        fileCount: 1,
        trigger: "enter-session",
        userAdjustedSidebar: false,
        userAdjustedFiles: false,
      }),
    ).toEqual({ sidebar: "expanded", files: "collapsed" })
  })

  it("switches to file-focused layout when streaming crosses the threshold", () => {
    expect(
      decideSessionLayout({
        viewport: "narrow",
        fileState: "present",
        fileCount: MANY_FILES,
        trigger: "files-changed",
        userAdjustedSidebar: false,
        userAdjustedFiles: false,
      }),
    ).toEqual({ sidebar: "rail", files: "expanded" })
  })

  it("leaves panels alone when new files stay below the threshold mid-session", () => {
    expect(
      decideSessionLayout({
        viewport: "wide",
        fileState: "present",
        fileCount: 1,
        trigger: "files-changed",
        userAdjustedSidebar: false,
        userAdjustedFiles: false,
      }),
    ).toEqual({ sidebar: "preserve", files: "preserve" })
  })

  it("preserves each panel independently after the user changes it", () => {
    expect(
      decideSessionLayout({
        viewport: "narrow",
        fileState: "present",
        fileCount: MANY_FILES,
        trigger: "files-changed",
        userAdjustedSidebar: true,
        userAdjustedFiles: false,
      }),
    ).toEqual({ sidebar: "preserve", files: "expanded" })

    expect(
      decideSessionLayout({
        viewport: "narrow",
        fileState: "present",
        fileCount: MANY_FILES,
        trigger: "files-changed",
        userAdjustedSidebar: false,
        userAdjustedFiles: true,
      }),
    ).toEqual({ sidebar: "rail", files: "preserve" })
  })

  it("uses the safe empty layout when the file check fails", () => {
    expect(
      decideSessionLayout({
        viewport: "narrow",
        fileState: "error",
        fileCount: 0,
        trigger: "enter-session",
        userAdjustedSidebar: false,
        userAdjustedFiles: false,
      }),
    ).toEqual({ sidebar: "expanded", files: "collapsed" })
  })

  it("does not change layout while the initial file check is loading", () => {
    expect(
      decideSessionLayout({
        viewport: "wide",
        fileState: "loading",
        fileCount: 0,
        trigger: "enter-session",
        userAdjustedSidebar: false,
        userAdjustedFiles: false,
      }),
    ).toEqual({ sidebar: "preserve", files: "preserve" })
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

describe("SIDEBAR_RAIL_ACTIONS", () => {
  it("keeps every high-frequency destination available in rail mode", () => {
    expect(SIDEBAR_RAIL_ACTIONS.map((action) => action.id)).toEqual([
      "new-chat",
      "search-history",
      "projects",
      "scheduled",
    ])
    expect(SIDEBAR_RAIL_ACTIONS.every((action) => action.label.length > 0)).toBe(true)
  })
})

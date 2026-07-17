import { describe, expect, it } from "vitest"

import {
  decideSessionLayout,
  shouldHandleWorkspaceChange,
} from "../src/components/layout/session-layout-policy"
import { SIDEBAR_RAIL_ACTIONS } from "../src/components/layout/sidebar-rail-actions"
import { getChatDensityClassNames } from "../src/components/layout/chat-density"

describe("decideSessionLayout", () => {
  it("keeps the sidebar open and files closed for a wide empty session", () => {
    expect(
      decideSessionLayout({
        viewport: "wide",
        fileState: "empty",
        trigger: "enter-session",
        userAdjustedSidebar: false,
        userAdjustedFiles: false,
      }),
    ).toEqual({ sidebar: "expanded", files: "collapsed" })
  })

  it("opens files without collapsing the sidebar for a wide session with files", () => {
    expect(
      decideSessionLayout({
        viewport: "wide",
        fileState: "present",
        trigger: "enter-session",
        userAdjustedSidebar: false,
        userAdjustedFiles: false,
      }),
    ).toEqual({ sidebar: "expanded", files: "expanded" })
  })

  it("keeps the sidebar open for a narrow empty session", () => {
    expect(
      decideSessionLayout({
        viewport: "narrow",
        fileState: "empty",
        trigger: "enter-session",
        userAdjustedSidebar: false,
        userAdjustedFiles: false,
      }),
    ).toEqual({ sidebar: "expanded", files: "collapsed" })
  })

  it("uses the rail and opens files for a narrow session with files", () => {
    expect(
      decideSessionLayout({
        viewport: "narrow",
        fileState: "present",
        trigger: "enter-session",
        userAdjustedSidebar: false,
        userAdjustedFiles: false,
      }),
    ).toEqual({ sidebar: "rail", files: "expanded" })
  })

  it("switches a narrow session to file-focused layout on its first file", () => {
    expect(
      decideSessionLayout({
        viewport: "narrow",
        fileState: "present",
        trigger: "first-file",
        userAdjustedSidebar: false,
        userAdjustedFiles: false,
      }),
    ).toEqual({ sidebar: "rail", files: "expanded" })
  })

  it("preserves each panel independently after the user changes it", () => {
    expect(
      decideSessionLayout({
        viewport: "narrow",
        fileState: "present",
        trigger: "first-file",
        userAdjustedSidebar: true,
        userAdjustedFiles: false,
      }),
    ).toEqual({ sidebar: "preserve", files: "expanded" })

    expect(
      decideSessionLayout({
        viewport: "narrow",
        fileState: "present",
        trigger: "first-file",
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
        trigger: "enter-session",
        userAdjustedSidebar: false,
        userAdjustedFiles: false,
      }),
    ).toEqual({ sidebar: "preserve", files: "preserve" })
  })
})

describe("shouldHandleWorkspaceChange", () => {
  it("accepts only the first file change for the active session", () => {
    expect(
      shouldHandleWorkspaceChange({
        activeSessionId: "session-a",
        changedSessionId: "session-a",
        firstFileHandled: false,
      }),
    ).toBe(true)
    expect(
      shouldHandleWorkspaceChange({
        activeSessionId: "session-a",
        changedSessionId: "session-b",
        firstFileHandled: false,
      }),
    ).toBe(false)
    expect(
      shouldHandleWorkspaceChange({
        activeSessionId: "session-a",
        changedSessionId: "session-a",
        firstFileHandled: true,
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

describe("getChatDensityClassNames", () => {
  it("keeps the ordinary chat narrower and more compact", () => {
    expect(getChatDensityClassNames("compact")).toMatchObject({
      root:
        "blade-chat-compact [&_.ProseMirror]:text-[14px]! [&_.ProseMirror]:leading-6!",
      messageListContent: "max-w-[720px]!",
      messageListInner: "gap-[22px]!",
      chatInputRoot: "px-6! py-3!",
      chatInputInner: "max-w-[720px]",
    })
  })

  it("does not override shared chat styles in default mode", () => {
    expect(getChatDensityClassNames("default")).toBeUndefined()
  })
})

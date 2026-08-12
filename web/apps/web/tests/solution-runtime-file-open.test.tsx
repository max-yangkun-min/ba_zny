// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/sol/custom/sess/session-1?file=output%2Freport.md&name=report.md" }

import { act, useEffect, useSyncExternalStore } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  activeSessionId: null as string | null,
  listeners: new Set<() => void>(),
  pushArtifact: vi.fn(),
  openSessionFileInPreview: vi.fn(),
  toastError: vi.fn(),
}))

function setActiveSession(sessionId: string) {
  mocks.activeSessionId = sessionId
  for (const listener of mocks.listeners) listener()
}

vi.mock("@/agent", () => ({
  LayoutType: {
    Default: "default",
    ChatOnly: "chat-only",
    SolutionEditor: "solution-editor",
    SkillEditor: "skill-editor",
    BladeCoa: "blade-coa",
    ChatPreview: "chat-preview",
    SolutionApp: "solution-app",
    Custom: "custom",
  },
  useSessionStore: (selector: (state: { activeSessionId: string | null }) => unknown) =>
    useSyncExternalStore(
      (listener) => {
        mocks.listeners.add(listener)
        return () => mocks.listeners.delete(listener)
      },
      () => selector({ activeSessionId: mocks.activeSessionId }),
    ),
  useUiStore: (selector: (state: { pushArtifact: typeof mocks.pushArtifact }) => unknown) =>
    selector({ pushArtifact: mocks.pushArtifact }),
}))
vi.mock("@/agent/lib/open-session-file", () => ({
  openSessionFileInPreview: mocks.openSessionFileInPreview,
}))
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }))
vi.mock("../src/layouts/ChatOnlyLayout", () => ({
  ChatOnlyLayout: ({ sessionId }: { sessionId: string }) => {
    useEffect(() => setActiveSession(sessionId), [sessionId])
    return null
  },
}))
vi.mock("../src/layouts/ChatPreviewLayout", () => ({ ChatPreviewLayout: () => null }))
vi.mock("../src/layouts/DefaultLayout", () => ({ DefaultLayout: () => null }))
vi.mock("../src/layouts/SkillEditorLayout", () => ({ SkillEditorLayout: () => null }))
vi.mock("../src/layouts/SolutionGenerateLayout", () => ({ SolutionGenerateLayout: () => null }))
vi.mock("../src/layouts/blade-coa-layout/BladeCoaLayout", () => ({ BladeCoaLayout: () => null }))
vi.mock("../src/layouts/dynamic-solution-layout/DynamicSolutionLayout", () => ({
  DynamicSolutionLayout: () => null,
}))
vi.mock("../src/layouts/solution-app/SolutionAppWorkspace", () => ({
  SolutionAppWorkspace: () => null,
}))
vi.mock("../src/components/layout/CenterPanel", () => ({ CenterPanel: () => null }))

import { SolutionRuntimeLayout } from "../src/layouts/SolutionRuntimeLayout"

const reactTestEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT: boolean
}
reactTestEnvironment.IS_REACT_ACT_ENVIRONMENT = true

describe("SolutionRuntimeLayout global-search file hand-off", () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    mocks.activeSessionId = null
    mocks.listeners.clear()
    mocks.pushArtifact.mockReset()
    mocks.openSessionFileInPreview.mockReset().mockResolvedValue(true)
    mocks.toastError.mockReset()
    window.history.replaceState(
      null,
      "",
      "/sol/custom/sess/session-1?file=output%2Freport.md&name=report.md",
    )
    container = document.createElement("div")
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  it("opens only after the Solution layout makes the session active", async () => {
    await act(async () => {
      root.render(
        <SolutionRuntimeLayout
          session={{
            id: "session-1",
            solution_id: "custom",
            solution: { layout_type: "chat-only" },
          } as never}
          sessionId="session-1"
          routeSolutionId="custom"
        />,
      )
    })

    expect(mocks.openSessionFileInPreview).toHaveBeenCalledWith(
      "session-1",
      "output/report.md",
      "report.md",
      mocks.pushArtifact,
    )
    expect(window.location.search).toBe("")
  })
})

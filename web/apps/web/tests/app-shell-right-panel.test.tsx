import { renderToStaticMarkup } from "react-dom/server"
import type { ReactNode } from "react"
import { describe, expect, it, vi } from "vitest"

vi.mock("wouter", () => ({ useLocation: () => ["/", () => {}], useSearch: () => "", useParams: () => ({}) }))


const uiState = vi.hoisted(() => ({
  rightPanelCollapsed: true,
  setRightPanelCollapsed: vi.fn(),
  artifacts: [],
  upsertArtifact: vi.fn(),
  removeArtifactByKey: vi.fn(),
  forceAutoJumpOffForCollapse: vi.fn(),
  restoreAutoJumpIfForcedOff: vi.fn(),
}))

vi.mock("@/agent", () => ({
  useSessionState: (_sessionId: string | null, selector: (state: { messages: never[] }) => unknown) =>
    selector({ messages: [] }),
  useSessionStore: (selector: (state: { activeSessionId: string }) => unknown) =>
    selector({ activeSessionId: "session-1" }),
  useUiStore: (selector: (state: typeof uiState) => unknown) => selector(uiState),
}))

vi.mock("@/stores/config-store", () => ({
  useConfigStore: (selector: (state: { browserUrl: string }) => unknown) =>
    selector({ browserUrl: "" }),
}))

const renderModeState = vi.hoisted(() => ({
  renderMode: "full",
}))

vi.mock("@/hooks/use-media-query", () => ({
  useMediaQuery: () => false,
}))

vi.mock("@/stores/render-mode-store", () => ({
  useRenderModeStore: (selector: (state: { renderMode: string }) => unknown) =>
    selector(renderModeState),
}))

vi.mock("../src/components/layout/CenterPanel", () => ({
  CenterPanel: () => <div data-testid="center-panel" />,
}))

vi.mock("../src/components/layout/RightPanel", () => ({
  RightPanel: () => <div data-testid="right-panel" />,
}))

vi.mock("../src/components/layout/SessionTitleBar", () => ({
  SessionTitleBar: () => <div />,
}))

vi.mock("../src/components/layout/UnifiedHeader", () => ({
  UnifiedHeader: () => <div data-testid="unified-header" />,
}))

vi.mock("@blade-hq/ui/composites/resizable", () => ({
  ResizablePanel: ({ children, id }: { children: ReactNode; id: string }) => (
    <section data-panel-id={id}>{children}</section>
  ),
  ResizablePanelGroup: ({ children }: { children: ReactNode }) => <main>{children}</main>,
  ResizableSeparator: ({ disabled }: { disabled?: boolean }) => (
    <div data-disabled={String(Boolean(disabled))} />
  ),
  usePanelRef: () => ({ current: null }),
  useDefaultLayout: () => ({ defaultLayout: undefined, onLayoutChanged: () => {} }),
}))

import { AppShell } from "../src/components/layout/AppShell"

describe("AppShell right panel", () => {
  it("keeps the desktop file panel mounted while it is collapsed", () => {
    const html = renderToStaticMarkup(<AppShell />)

    expect(html).toContain('data-panel-id="chat-route-right"')
    expect(html).not.toContain('data-testid="right-panel"')
    expect(html).toContain('data-disabled="true"')
  })

  it("renders the file area after expanding the mounted panel", () => {
    uiState.rightPanelCollapsed = false

    const html = renderToStaticMarkup(<AppShell />)

    expect(html).toContain('data-panel-id="chat-route-right"')
    expect(html).toContain('data-testid="right-panel"')
    expect(html).toContain('data-disabled="false"')
    uiState.rightPanelCollapsed = true
  })

  it("keeps the file panel toggle in lite mode", () => {
    renderModeState.renderMode = "lite"

    const html = renderToStaticMarkup(<AppShell />)

    expect(html).toContain('data-testid="unified-header"')
    expect(html).toContain('data-panel-id="chat-route-right"')
    renderModeState.renderMode = "full"
  })
})

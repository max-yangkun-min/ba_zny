import { renderToStaticMarkup } from "react-dom/server"
import type { ReactNode } from "react"
import { describe, expect, it, vi } from "vitest"

// CenterPanel 用 wouter 做「已安装技能 → /skills」的导航；这两个用例是 SSR 渲染，
// 没有真实路由环境，只给一个不跳转的桩。
vi.mock("wouter", () => ({ useLocation: () => ["/", () => {}], useSearch: () => "", useParams: () => ({}) }))


const uiState = vi.hoisted(() => ({
  rightPanelCollapsed: true,
  setRightPanelCollapsed: vi.fn(),
  artifacts: [],
  upsertArtifact: vi.fn(),
  removeArtifactByKey: vi.fn(),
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

vi.mock("../src/components/layout/use-session-layout-controller", () => ({
  useSessionLayoutController: () => ({
    sidebarMode: "expanded",
    handleSidebarModeChange: vi.fn(),
    handleRightPanelCollapsedChange: vi.fn(),
  }),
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

vi.mock("../src/components/layout/UnifiedShell", () => ({
  UnifiedShell: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}))

vi.mock("react-resizable-panels", () => ({
  Panel: ({ children, id }: { children: ReactNode; id: string }) => (
    <section data-panel-id={id}>{children}</section>
  ),
  PanelGroup: ({ children }: { children: ReactNode }) => <main>{children}</main>,
  PanelResizeHandle: ({ disabled, tabIndex }: { disabled?: boolean; tabIndex?: number }) => (
    <div data-disabled={disabled} tabIndex={tabIndex} />
  ),
}))

import { AppShell } from "../src/components/layout/AppShell"

describe("AppShell right panel", () => {
  it("keeps the desktop file panel mounted while it is collapsed", () => {
    const html = renderToStaticMarkup(<AppShell />)

    expect(html).toContain('data-panel-id="chat-route-right"')
    expect(html).not.toContain('data-testid="right-panel"')
    expect(html).toContain('data-disabled="true"')
    expect(html).toContain('tabindex="-1"')
  })

  it("renders the file area after expanding the mounted panel", () => {
    uiState.rightPanelCollapsed = false

    const html = renderToStaticMarkup(<AppShell />)

    expect(html).toContain('data-panel-id="chat-route-right"')
    expect(html).toContain('data-testid="right-panel"')
    expect(html).toContain('data-disabled="false"')
    expect(html).toContain('tabindex="0"')
    uiState.rightPanelCollapsed = true
  })

  it("keeps the file panel toggle in lite mode", () => {
    // 轻量模式只精简对话内容；如果以后又拆出独立布局，也必须保留顶栏开关和右侧面板槽。
    renderModeState.renderMode = "lite"

    const html = renderToStaticMarkup(<AppShell />)

    expect(html).toContain('data-testid="unified-header"')
    expect(html).toContain('data-panel-id="chat-route-right"')
    renderModeState.renderMode = "full"
  })
})

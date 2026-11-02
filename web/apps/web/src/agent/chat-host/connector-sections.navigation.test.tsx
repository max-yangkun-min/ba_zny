// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { ConnectorAccountsSection } from "./connector-sections"
import * as sessionsApi from "../api/sessions"

vi.mock("../components/chat/ComputerPickerPanel", () => ({ ComputerPickerPanel: () => null }))
vi.mock("../components/chat/PhonePickerPanel", () => ({ PhonePickerPanel: () => null }))
vi.mock("../components/chat/connector-actions", () => ({ useConnectorActions: () => ({}) }))
vi.mock("../api/sessions", () => ({ createSessionWithRequest: vi.fn() }))

it("GitHub 打开连接管理，不创建授权对话", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const container = document.createElement("div")
  const root = createRoot(container)
  const closePanel = vi.fn()
  const assign = vi.fn()
  const open = vi.fn()
  try {
    await act(async () => root.render(<ConnectorAccountsSection query="GitHub" closePanel={closePanel} />))
    vi.stubGlobal("window", { location: { assign }, open })
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="GitHub：连接 / 管理"]')
    expect(button).toBeTruthy()
    await act(async () => button!.click())
    expect(assign).toHaveBeenCalledWith("/connectors")
    expect(closePanel).toHaveBeenCalledOnce()
    expect(open).not.toHaveBeenCalled()
    expect(sessionsApi.createSessionWithRequest).not.toHaveBeenCalled()
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
})

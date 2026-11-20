// @vitest-environment jsdom
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { useBrowserMirrorAvailable } from "./use-browser-mirror-available"

const fixture = vi.hoisted(() => ({ client: { token: "alice" }, policy: true, value: null as null | { status: string; capabilities: string[] } }))
vi.mock("@/agent", () => ({ useBladeClient: () => fixture.client, useUiStore: (selector: (state: { browserSelectedSessionId: null }) => unknown) => selector({browserSelectedSessionId:null}), apiFetch: vi.fn() }))
vi.mock("@blade-hq/agent-react", () => ({ useCapabilities: () => fixture.value }))
vi.mock("@/components/browser/use-browser-capability", () => ({ useBrowserCapability: () => ({ data: { enabled: fixture.policy } }) }))
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
it("keeps the open browser while revalidating but clears it on denial or identity change", () => {
  fixture.value = { status: "known", capabilities: ["browser.use"] }
  const container = document.createElement("div")
  const root = createRoot(container)
  function Probe() { return <span>{String(useBrowserMirrorAvailable("session", false))}</span> }
  const render = () => act(() => root.render(<Probe />))
  render()
  expect(container.textContent).toBe("true")
  fixture.value = null
  render()
  expect(container.textContent).toBe("true")
  fixture.policy = false
  render()
  expect(container.textContent).toBe("false")
  fixture.policy = true
  fixture.value = { status: "known", capabilities: [] }
  render()
  expect(container.textContent).toBe("false")
  fixture.value = { status: "known", capabilities: ["browser.use"] }
  render()
  fixture.client.token = "bob"
  fixture.value = null
  render()
  expect(container.textContent).toBe("false")
  act(() => root.unmount())
})

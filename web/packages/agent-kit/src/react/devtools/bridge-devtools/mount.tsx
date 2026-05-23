import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { BridgeDevtoolsFab } from "./BridgeDevtoolsFab"
import { useBridgeDevtoolsStore } from "./store"
import { flushPendingBridgeEvents, flushPendingIframeRegistrations } from "./tap"
import type { BridgeDevtoolsHook } from "./types"

let mounted = false

export function mountBridgeDevtools() {
  if (mounted || typeof document === "undefined") return
  mounted = true

  const hook: BridgeDevtoolsHook = {
    record: (event) => useBridgeDevtoolsStore.getState().record(event),
    registerIframe: (entry) => useBridgeDevtoolsStore.getState().registerIframe(entry),
  }
  globalThis.__bladeBridgeDevtools = hook
  flushPendingBridgeEvents()
  flushPendingIframeRegistrations()

  const container = document.createElement("div")
  container.id = "blade-bridge-devtools-root"
  document.body.appendChild(container)
  createRoot(container).render(
    <StrictMode>
      <BridgeDevtoolsFab />
    </StrictMode>,
  )
}

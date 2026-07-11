export function postToAgent(action: string, payload: Record<string, unknown>) {
  if (window.parent === window) return
  window.parent.postMessage({ __bladeBridge: true, direction: "host-to-agent", action, payload }, "*")
}

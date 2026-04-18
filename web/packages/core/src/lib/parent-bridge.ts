import { resourceBridgeDispatch, type ResourceBridgeAction } from "./resource-bridge"

const HOST_BRIDGE_ACTIONS = ["addContext", "appendInput", "sendMessage"] as const

interface LegacyResourceBridgeEnvelope {
  __resourceBridge: true
  action: string
  payload?: unknown
}

export interface BladeBridgeEnvelope {
  __bladeBridge: true
  direction: "agent-to-host" | "host-to-agent"
  action: string
  payload?: unknown
  meta?: {
    sessionId?: string
    toolCallId?: string
    timestamp?: number
  }
}

export interface HostBridgeStateSnapshot {
  sessionId: string | null
  activeSessionId: string | null
  isStreaming: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isAllowedBridgeAction(action: string): action is ResourceBridgeAction {
  return HOST_BRIDGE_ACTIONS.includes(action as ResourceBridgeAction)
}

function isBladeBridgeEnvelope(value: unknown): value is BladeBridgeEnvelope {
  return (
    isRecord(value) &&
    value.__bladeBridge === true &&
    typeof value.action === "string" &&
    (value.direction === "agent-to-host" || value.direction === "host-to-agent")
  )
}

function isLegacyResourceBridgeEnvelope(value: unknown): value is LegacyResourceBridgeEnvelope {
  return isRecord(value) && value.__resourceBridge === true && typeof value.action === "string"
}

function toBridgeActionEnvelope(
  value: unknown,
): Pick<BladeBridgeEnvelope, "action" | "payload"> | null {
  if (isBladeBridgeEnvelope(value)) {
    return {
      action: value.action,
      payload: value.payload,
    }
  }

  if (isLegacyResourceBridgeEnvelope(value)) {
    return {
      action: value.action,
      payload: value.payload,
    }
  }

  return null
}

export function isInsideIframe() {
  return typeof window !== "undefined" && window.parent !== window
}

export function postToParent(envelope: BladeBridgeEnvelope) {
  if (!isInsideIframe()) {
    return
  }

  try {
    window.parent.postMessage(envelope, "*")
  } catch (error) {
    console.debug("[parent-bridge] failed to post message to parent", error)
  }
}

export function attachHostBridgeListener(getState: () => HostBridgeStateSnapshot) {
  if (typeof window === "undefined") {
    return () => {}
  }

  const listener = (event: MessageEvent) => {
    const envelope = toBridgeActionEnvelope(event.data)
    if (!envelope || !isAllowedBridgeAction(envelope.action)) {
      return
    }

    const { sessionId, activeSessionId, isStreaming } = getState()
    if (!sessionId) {
      return
    }

    resourceBridgeDispatch({
      sessionId,
      activeSessionId,
      isStreaming,
      action: envelope.action,
      payload: envelope.payload,
    })
  }

  window.addEventListener("message", listener)
  return () => {
    window.removeEventListener("message", listener)
  }
}

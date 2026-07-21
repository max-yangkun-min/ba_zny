import { useUiBridgeStore } from "../stores/ui-bridge-store"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function getNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

function hasUserActivation() {
  if (typeof navigator === "undefined") {
    return false
  }
  return navigator.userActivation?.isActive === true
}

const BRIDGE_ACTIONS = ["addContext", "appendInput", "sendMessage"] as const

export type ResourceBridgeAction = (typeof BRIDGE_ACTIONS)[number]

export interface ResourceBridgeDispatchParams {
  sessionId: string
  activeSessionId: string | null
  isStreaming: boolean
  action: string
  payload?: unknown
}

function isBridgeAction(action: string): action is ResourceBridgeAction {
  return BRIDGE_ACTIONS.includes(action as ResourceBridgeAction)
}

export function resourceBridgeDispatch({
  sessionId,
  activeSessionId,
  isStreaming,
  action,
  payload,
}: ResourceBridgeDispatchParams): boolean {
  if (!sessionId || !activeSessionId || sessionId !== activeSessionId) {
    return false
  }

  if (!isBridgeAction(action)) {
    return false
  }

  const bridgeStore = useUiBridgeStore.getState()

  if (action === "addContext") {
    if (!isRecord(payload)) return false
    const content = getNonEmptyString(payload.content)
    const label = getNonEmptyString(payload.label)
    if (!content || !label) return false
    bridgeStore.addPendingContext(sessionId, { content, label })
    return true
  }

  if (action === "appendInput") {
    if (!isRecord(payload)) return false
    const text = getNonEmptyString(payload.text)
    if (!text) return false
    bridgeStore.addDraftAppend(sessionId, text)
    return true
  }

  if (isStreaming || !hasUserActivation()) {
    return false
  }

  bridgeStore.addSendRequest(sessionId)
  return true
}

import { getSocket } from "../api/socket"
import { useChatStore } from "../stores/chat-store"
import { useSessionStore } from "../stores/session-store"

export type ResourceBridgeAction = "setInput" | "appendInput" | "addContext" | "sendMessage"

export interface ResourceBridgePayload {
  text?: unknown
  label?: unknown
  content?: unknown
}

function getNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null
}

export function resourceBridgeDispatch(
  sessionId: string,
  action: string,
  payload: Record<string, unknown>,
): void {
  if (!sessionId) {
    return
  }

  const sessionStore = useSessionStore.getState()

  switch (action) {
    case "setInput": {
      const text = getNonEmptyString(payload.text)
      if (!text) {
        return
      }
      sessionStore.setRewindDraft(sessionId, text)
      return
    }
    case "appendInput": {
      const text = getNonEmptyString(payload.text)
      if (!text) {
        return
      }
      sessionStore.appendDraftText(sessionId, text)
      return
    }
    case "addContext": {
      const content = getNonEmptyString(payload.content)
      if (!content) {
        return
      }
      sessionStore.addPendingContext(sessionId, {
        label: typeof payload.label === "string" ? payload.label : undefined,
        content,
      })
      return
    }
    case "sendMessage": {
      const text = getNonEmptyString(payload.text)
      if (!text) {
        return
      }
      const session = sessionStore.sessions.find((s) => s.id === sessionId)
      if (session?.viewer_role === "viewer") {
        return
      }
      if (useChatStore.getState().isStreaming[sessionId] ?? false) {
        return
      }
      const mode = sessionStore.modes[sessionId]
      getSocket().send(sessionId, text, mode)
      return
    }
    default:
      return
  }
}

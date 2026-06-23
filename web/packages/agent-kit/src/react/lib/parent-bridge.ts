import { uploadSessionSkill } from "../api/partner-skill"
import { tapBridgeEvent } from "../devtools/bridge-devtools/tap"
import { parseSessionSkillUploadPayload } from "../schemas/partner-skill"
import { resourceBridgeDispatch, type ResourceBridgeAction } from "./resource-bridge"

interface QueryClientLike {
  invalidateQueries: (filters: { queryKey: readonly unknown[] }) => unknown
}

function invalidateSkillStats(sessionId: string) {
  const queryClient = (globalThis as { __agentQueryClient?: QueryClientLike }).__agentQueryClient
  if (!queryClient) return
  void queryClient.invalidateQueries({ queryKey: ["skill-stats", sessionId] })
}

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

export type BladeBridgeHandler = (envelope: BladeBridgeEnvelope) => void

const bridgeHandlers = new Set<BladeBridgeHandler>()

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

interface ParsedBridgeEnvelope {
  action: string
  payload?: unknown
  direction?: "host-to-agent" | "agent-to-host"
  canonical: boolean
}

function toBridgeActionEnvelope(value: unknown): ParsedBridgeEnvelope | null {
  if (isBladeBridgeEnvelope(value)) {
    return {
      action: value.action,
      payload: value.payload,
      direction: value.direction,
      canonical: true,
    }
  }

  if (isLegacyResourceBridgeEnvelope(value)) {
    return { action: value.action, payload: value.payload, canonical: false }
  }

  return null
}

export function isInsideIframe() {
  return typeof window !== "undefined" && window.parent !== window
}

export function subscribeBladeBridge(handler: BladeBridgeHandler) {
  bridgeHandlers.add(handler)
  return () => {
    bridgeHandlers.delete(handler)
  }
}

export function dispatchBladeBridge(envelope: BladeBridgeEnvelope) {
  for (const handler of bridgeHandlers) {
    try {
      handler(envelope)
    } catch (error) {
      console.debug("[parent-bridge] bridge handler failed", error)
    }
  }
}

export function postToParent(envelope: BladeBridgeEnvelope) {
  if (!isInsideIframe()) {
    return
  }

  tapBridgeEvent({
    side: "agent",
    direction: envelope.direction,
    action: envelope.action,
    payload: envelope.payload,
    meta: envelope.meta as Record<string, unknown> | undefined,
  })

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
    if (!envelope) {
      return
    }

    const { sessionId, activeSessionId, isStreaming } = getState()

    const tap = (note: string | undefined, rejected: boolean) => {
      tapBridgeEvent({
        side: "agent",
        direction: envelope.direction ?? "host-to-agent",
        action: envelope.action,
        payload: envelope.payload,
        meta: { canonical: envelope.canonical, sessionId: sessionId ?? null },
        note,
        rejected,
      })
    }

    if (!sessionId) {
      tap("ignored: no active session", true)
      return
    }

    switch (envelope.action) {
      case "installSkill":
      case "uploadSessionSkill":
        // uploadSessionSkill 属于高权限操作（会把可执行代码写入会话 skills 目录），
        // 收紧信任边界：只接受带 direction=host-to-agent 的 __bladeBridge 信封。
        // 这样一来：
        //  - 外部 host 页面通过标准 envelope 推送 → 允许
        //  - 内嵌 _meta.ui 卡片通过标准 envelope 推送 → 允许
        //  - 任何 legacy __resourceBridge 或缺失 direction 的消息 → 拒绝
        if (!envelope.canonical || envelope.direction !== "host-to-agent") {
          tap(
            "uploadSessionSkill rejected: requires __bladeBridge envelope with direction=host-to-agent",
            true,
          )
          console.warn(
            "[parent-bridge] uploadSessionSkill rejected: requires __bladeBridge envelope with direction=host-to-agent",
          )
          return
        }
        tap(undefined, false)
        try {
          const payload = parseSessionSkillUploadPayload(envelope.payload)
          void uploadSessionSkill(sessionId, payload)
            .then(() => {
              invalidateSkillStats(sessionId)
            })
            .catch((error) => {
              console.warn("[parent-bridge] uploadSessionSkill request failed", error)
            })
        } catch (error) {
          console.warn("[parent-bridge] invalid uploadSessionSkill payload", error)
        }
        return
      default:
        if (!isAllowedBridgeAction(envelope.action)) {
          tap(`rejected: action not in allowlist [${HOST_BRIDGE_ACTIONS.join(", ")}]`, true)
          return
        }
        tap(undefined, false)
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

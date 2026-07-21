export type BridgeEventSide = "agent" | "host"

export type BridgeEventDirection =
  | "host-to-agent"
  | "agent-to-host"
  | "host-to-iframe"
  | "iframe-to-host"

export interface BridgeEventInput {
  side: BridgeEventSide
  direction: BridgeEventDirection
  action: string
  payload?: unknown
  meta?: Record<string, unknown>
  iframeKey?: string
  iframeLabel?: string
  note?: string
  rejected?: boolean
}

export interface BridgeEventRecord extends BridgeEventInput {
  id: string
  ts: number
}

export interface RegisteredIframeEntry {
  key: string
  label: string
  getContentWindow: () => Window | null
}

export interface BridgeDevtoolsHook {
  record: (event: BridgeEventInput) => void
  registerIframe: (entry: RegisteredIframeEntry) => () => void
}

declare global {
  var __bladeBridgeDevtools: BridgeDevtoolsHook | undefined
}

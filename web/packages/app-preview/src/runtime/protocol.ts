export const BLADE_PREVIEW_PROTOCOL_VERSION = 1 as const

export type BladePreviewAction = "ready" | "start" | "cancel" | "selected" | "error"
export type BladePreviewDirection = "host-to-preview" | "preview-to-host"

export interface BladeSourceLocation {
  path: string
  line: number
  column?: number
}

export interface BladeComponentSelection {
  requestId: string
  tag: string
  componentName?: string
  source?: BladeSourceLocation
  selector?: string
  rect?: { x: number; y: number; width: number; height: number }
  viewport?: { width: number; height: number; devicePixelRatio: number }
}

export interface BladePreviewEnvelope {
  __bladePreview: true
  version: 1
  direction: BladePreviewDirection
  action: BladePreviewAction
  payload: Record<string, unknown>
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const hasOnlyKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key))

const isBoundedString = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length >= 1 && value.length <= max

const isFinitePageNumber = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 10_000_000

const isPositiveInteger = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 10_000_000

export const isBladeRequestId = (value: unknown): value is string => isBoundedString(value, 100)

const isSource = (value: unknown): value is BladeSourceLocation => {
  if (!isRecord(value) || !hasOnlyKeys(value, ["path", "line", "column"])) return false
  if (!isBoundedString(value.path, 500) || !isPositiveInteger(value.line)) return false
  return value.column === undefined || isPositiveInteger(value.column)
}

const isRect = (value: unknown): value is NonNullable<BladeComponentSelection["rect"]> =>
  isRecord(value) &&
  hasOnlyKeys(value, ["x", "y", "width", "height"]) &&
  isFinitePageNumber(value.x) &&
  isFinitePageNumber(value.y) &&
  isFinitePageNumber(value.width) &&
  isFinitePageNumber(value.height) &&
  (value.width as number) >= 0 &&
  (value.height as number) >= 0

const isViewport = (value: unknown): value is NonNullable<BladeComponentSelection["viewport"]> =>
  isRecord(value) &&
  hasOnlyKeys(value, ["width", "height", "devicePixelRatio"]) &&
  isFinitePageNumber(value.width) &&
  isFinitePageNumber(value.height) &&
  isFinitePageNumber(value.devicePixelRatio) &&
  (value.width as number) >= 0 &&
  (value.height as number) >= 0 &&
  (value.devicePixelRatio as number) > 0

export const isBladeComponentSelection = (value: unknown): value is BladeComponentSelection => {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ["requestId", "tag", "componentName", "source", "selector", "rect", "viewport"]) ||
    !isBladeRequestId(value.requestId) ||
    !isBoundedString(value.tag, 64)
  ) {
    return false
  }
  if (value.componentName !== undefined && !isBoundedString(value.componentName, 200)) return false
  if (value.source !== undefined && !isSource(value.source)) return false
  if (value.selector !== undefined && !isBoundedString(value.selector, 2000)) return false
  if (value.rect !== undefined && !isRect(value.rect)) return false
  if (value.viewport !== undefined && !isViewport(value.viewport)) return false
  return true
}

export const parseBladePreviewEnvelope = (value: unknown): BladePreviewEnvelope | null => {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ["__bladePreview", "version", "direction", "action", "payload"]) ||
    value.__bladePreview !== true ||
    value.version !== BLADE_PREVIEW_PROTOCOL_VERSION ||
    (value.direction !== "host-to-preview" && value.direction !== "preview-to-host") ||
    !["ready", "start", "cancel", "selected", "error"].includes(String(value.action)) ||
    !isRecord(value.payload)
  ) {
    return null
  }

  const { action, direction, payload } = value
  if (action === "ready") {
    if (direction !== "preview-to-host" || Object.keys(payload).length !== 0) return null
  } else if (action === "start") {
    if (direction !== "host-to-preview") return null
    if (!hasOnlyKeys(payload, ["requestId"]) || !isBladeRequestId(payload.requestId)) return null
  } else if (action === "cancel") {
    if (!hasOnlyKeys(payload, ["requestId"]) || !isBladeRequestId(payload.requestId)) return null
  } else if (action === "selected") {
    if (direction !== "preview-to-host" || !isBladeComponentSelection(payload)) return null
  } else if (
    direction !== "preview-to-host" ||
    !hasOnlyKeys(payload, ["requestId", "code"]) ||
    !isBladeRequestId(payload.requestId) ||
    payload.code !== "selection_failed"
  ) {
    return null
  }
  return value as unknown as BladePreviewEnvelope
}

export const parseTrustedBladePreviewMessage = (
  event: Pick<MessageEvent, "data" | "origin" | "source">,
  expectedSource: MessageEventSource | null,
  expectedOrigin: string,
): BladePreviewEnvelope | null => {
  if (!expectedSource || event.source !== expectedSource || event.origin !== expectedOrigin) return null
  return parseBladePreviewEnvelope(event.data)
}

export const createBladePreviewEnvelope = (
  direction: BladePreviewDirection,
  action: BladePreviewAction,
  payload: Record<string, unknown>,
): BladePreviewEnvelope => ({
  __bladePreview: true,
  version: BLADE_PREVIEW_PROTOCOL_VERSION,
  direction,
  action,
  payload,
})

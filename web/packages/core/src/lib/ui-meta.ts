export interface UiMeta {
  resourceUri?: string
  resourceURI?: string
  resourceHTML?: string
  target: "inline" | "preview"
  height: number
  title?: string
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function isPositiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
}

export function isUiMeta(value: unknown): value is UiMeta {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false
  }
  const raw = value as Record<string, unknown>
  if (raw.target !== "inline" && raw.target !== "preview") {
    return false
  }
  if (!isPositiveNumber(raw.height)) {
    return false
  }
  if (
    !isNonEmptyString(raw.resourceHTML) &&
    !isNonEmptyString(raw.resourceUri) &&
    !isNonEmptyString(raw.resourceURI)
  ) {
    return false
  }
  if (raw.title != null && !isNonEmptyString(raw.title)) {
    return false
  }
  return true
}

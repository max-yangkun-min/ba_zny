function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function getNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

function safeParseJson(value?: string | null): unknown {
  if (!value) return null
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

function getUiMeta(data: Record<string, unknown>): Record<string, unknown> | null {
  const meta = isRecord(data._meta) ? data._meta : null
  return isRecord(meta?.ui) ? meta.ui : null
}

function pickPreviewUrl(data: Record<string, unknown>): string | null {
  const uiMeta = getUiMeta(data)
  return getNonEmptyString(uiMeta?.resourceUri)
}

function pickPreviewTitle(data: Record<string, unknown>): string | null {
  const uiMeta = getUiMeta(data)
  return (
    getNonEmptyString(uiMeta?.title) ??
    getNonEmptyString(uiMeta?.resourceTitle) ??
    null
  )
}

function getPreviewCandidates(data: Record<string, unknown>): Record<string, unknown>[] {
  const candidates = [data]

  const nestedResult = isRecord(data.result) ? data.result : null
  if (nestedResult) candidates.push(nestedResult)

  const nestedData = isRecord(data.data) ? data.data : null
  if (nestedData) candidates.push(nestedData)

  return candidates
}

export interface ToolResultPreview {
  title?: string
  url: string
}

export function extractToolResultPreview(result?: string | null): ToolResultPreview | null {
  const parsed = safeParseJson(result)
  if (!isRecord(parsed)) return null

  for (const candidate of getPreviewCandidates(parsed)) {
    const url = pickPreviewUrl(candidate)
    if (!url) continue

    const title = pickPreviewTitle(candidate)
    return title ? { url, title } : { url }
  }

  return null
}

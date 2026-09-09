import { isRecord } from "../shared/type-guards"

/** Archived MCP App data. Credentials and executable server configuration are excluded. */
export interface McpAppData {
  sourceId: string
  resourceUri: string
  mimeType: string
  resourceMeta: Record<string, unknown>
  toolInput: Record<string, unknown>
  toolResult: Record<string, unknown>
}

export interface McpAppArchive extends McpAppData {
  html: string
  plugin: string
  /** Restore the last successful view before delivering a saved failure. */
  previousToolInput?: Record<string, unknown>
  previousToolResult?: Record<string, unknown>
}

export function isMcpAppData(value: unknown): value is McpAppData {
  return (
    isRecord(value) &&
    typeof value.sourceId === "string" && value.sourceId.length > 0 &&
    typeof value.resourceUri === "string" && value.resourceUri.startsWith("ui://") &&
    typeof value.mimeType === "string" &&
    isRecord(value.resourceMeta) && isRecord(value.toolInput) && isRecord(value.toolResult)
  )
}

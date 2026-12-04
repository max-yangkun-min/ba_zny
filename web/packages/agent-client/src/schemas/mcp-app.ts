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

export interface McpAppToolInfo {
  id?: string
  tool: {
    name: string
    title?: string
    description?: string
    inputSchema?: Record<string, unknown>
  }
}

export interface McpAppArchive extends McpAppData {
  html: string
  plugin: string
  /** Optional MCP Tool definition metadata for SEP-1865 hostContext.toolInfo. */
  toolInfo?: McpAppToolInfo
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


export interface McpAppCallRequest {
  request_id: string
  name: string
  arguments: Record<string, unknown>
}

export interface McpAppCallResponse {
  response: Record<string, unknown>
  replayed: boolean
}

/** Latest model-context state one MCP App saved for its own card. */
export interface McpAppContextState {
  revision: string
  content: string
  plugin: string | null
  server_alias: string | null
}

export interface McpAppContextUpdate {
  request_id: string
  /** null on the first save; the server rejects a stale revision. */
  expected_revision: string | null
  content: string
}

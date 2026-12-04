import type {
  BladeClient,
  McpAppArchive,
  McpAppCallRequest,
  McpAppCallResponse,
  McpAppContextState,
  McpAppContextUpdate,
} from "@blade-hq/agent-client"

export interface McpAppMessage {
  sessionId: string
  sourceId: string
  label: string
  content: string
}

/**
 * Host transport contract for standard MCP App cards.
 *
 * Hosts that talk to Blade Agent directly omit this prop and rely on
 * BladeClient; hosts with their own authenticated backend (such as Personal
 * Agent) inject a transport so browsers never hold BA tokens directly.
 */
export interface McpAppTransport {
  getArchive: (options?: { signal?: AbortSignal }) => Promise<McpAppArchive>
  callTool: (
    body: McpAppCallRequest,
    options?: { signal?: AbortSignal },
  ) => Promise<McpAppCallResponse>
  subscribeChanged?: (listener: () => void) => () => void
  getContext?: (options?: { signal?: AbortSignal }) => Promise<McpAppContextState | null>
  updateContext?: (
    body: McpAppContextUpdate,
    options?: { signal?: AbortSignal },
  ) => Promise<{ revision: string }>
}

export interface McpAppCardProps {
  /** BA session ID (required when using default BladeClient transport; optional with custom transport). */
  sessionId?: string
  /** Archived MCP App source ID or host card ID. */
  sourceId: string
  client?: BladeClient
  transport?: McpAppTransport
  onMessage?: (message: McpAppMessage) => void
}

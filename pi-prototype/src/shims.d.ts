declare module "@mariozechner/pi-coding-agent" {
  export interface ToolResultContent {
    type: string
    text?: string
  }

  export interface ToolExecutionResult {
    content?: ToolResultContent[]
    details?: Record<string, unknown>
  }

  export interface ToolContext {
    agentId?: string
    metadata?: Record<string, unknown>
    registerTool?(tool: ToolDefinition): Promise<void> | void
    setActiveTools?(toolNames: string[]): Promise<void> | void
    [key: string]: unknown
  }

  export interface ToolDefinition {
    name: string
    label?: string
    description?: string
    parameters?: unknown
    execute(
      toolCallId: string,
      params: Record<string, unknown>,
      signal: AbortSignal,
      onUpdate?: (update: unknown) => void | Promise<void>,
      ctx?: ToolContext,
    ): Promise<ToolExecutionResult> | ToolExecutionResult
  }

  export interface SessionEventMap {
    before_provider_request: unknown
    message_start: unknown
    message_end: unknown
    tool_execution_start: unknown
    tool_execution_end: unknown
    turn_end: unknown
    agent_end: unknown
    session_shutdown: unknown
  }

  export type ExtensionEventName = keyof SessionEventMap | (string & {})

  export interface ExtensionApi {
    on(
      eventName: ExtensionEventName,
      handler: (event: unknown, ctx: Record<string, unknown>) => void | Promise<void>,
    ): void
    sendMessage?(
      message: Record<string, unknown>,
      options?: { deliverAs?: string },
    ): Promise<void> | void
    registerTool?(tool: ToolDefinition): Promise<void> | void
    setActiveTools?(toolNames: string[]): Promise<void> | void
    [key: string]: unknown
  }

  export type ExtensionFactory = (pi: ExtensionApi) => void | Promise<void>

  export interface AgentRunResult {
    text?: string
    output?: string
    [key: string]: unknown
  }

  export interface AgentSession {
    run(
      input: string,
      options?: { signal?: AbortSignal; metadata?: Record<string, unknown> },
    ): Promise<AgentRunResult>
    abort?(reason?: string): Promise<void> | void
    shutdown?(): Promise<void> | void
    registerTool?(tool: ToolDefinition): Promise<void> | void
    setActiveTools?(toolNames: string[]): Promise<void> | void
    [key: string]: unknown
  }

  export interface CreateAgentSessionOptions {
    cwd: string
    systemPrompt?: string
    tools?: ToolDefinition[]
    customTools?: ToolDefinition[]
    extensions?: ExtensionFactory[]
    sessionManager?: unknown
    model?: string
    metadata?: Record<string, unknown>
    [key: string]: unknown
  }

  export function createAgentSession(
    options: CreateAgentSessionOptions,
  ): Promise<{ session: AgentSession }>

  export function createCodingTools(cwd: string): ToolDefinition[]

  export const SessionManager: {
    inMemory(): unknown
  }
}

declare module "@modelcontextprotocol/sdk/client/index.js" {
  export interface ClientInfo {
    name: string
    version: string
  }

  export interface ListToolsResult {
    tools: unknown[]
    nextCursor?: string
  }

  export interface CallToolResult {
    content?: unknown[]
    structuredContent?: unknown
  }

  export class Client {
    constructor(info: ClientInfo)
    connect(transport: unknown): Promise<void>
    listTools(args?: { cursor?: string }): Promise<ListToolsResult>
    callTool(args: { name: string; arguments?: Record<string, unknown> }): Promise<CallToolResult>
    close(): Promise<void>
  }
}

declare module "@modelcontextprotocol/sdk/client/streamableHttp.js" {
  export class StreamableHTTPClientTransport {
    constructor(url: URL)
    terminateSession(): Promise<void>
  }
}

declare module "yaml" {
  const YAML: {
    parse(input: string): unknown
    stringify(value: unknown): string
  }

  export default YAML
}

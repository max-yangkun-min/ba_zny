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

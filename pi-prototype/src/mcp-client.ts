import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"

import type { JsonObject, McpClientPoolOptions, McpToolInfo } from "./types.js"
import { isRecord } from "./utils.js"

const DEFAULT_REGISTRY_URL = "http://localhost:8765"

interface ListToolsResponse {
  tools?: unknown[]
  nextCursor?: string
}

interface CallToolResponse {
  content?: unknown[]
  structuredContent?: unknown
  isError?: boolean
}

export interface McpCallToolResult {
  text: string
  isError: boolean
}

export class McpClientPool {
  readonly registryUrl: string

  #clientName: string
  #clientVersion: string
  #clients = new Map<string, Client>()
  #transports = new Map<string, StreamableHTTPClientTransport>()
  #pending = new Map<string, Promise<Client>>()

  constructor(options: McpClientPoolOptions = {}) {
    this.registryUrl = normalizeBaseUrl(options.registryUrl ?? DEFAULT_REGISTRY_URL)
    this.#clientName = options.clientName ?? "pi-prototype"
    this.#clientVersion = options.clientVersion ?? "0.1.0"
  }

  async getClient(skillDirName: string): Promise<Client> {
    const cached = this.#clients.get(skillDirName)
    if (cached) {
      return cached
    }

    const pending = this.#pending.get(skillDirName)
    if (pending) {
      return pending
    }

    const connection = this.#connect(skillDirName)
    this.#pending.set(skillDirName, connection)
    return connection
  }

  async listTools(skillDirName: string): Promise<McpToolInfo[]> {
    const client = await this.getClient(skillDirName)
    const tools: McpToolInfo[] = []
    let cursor: string | undefined

    do {
      const response = (cursor
        ? await client.listTools({ cursor })
        : await client.listTools()) as ListToolsResponse

      const pageTools = Array.isArray(response.tools) ? response.tools : []
      for (const tool of pageTools) {
        const normalized = normalizeTool(tool)
        if (normalized) {
          tools.push(normalized)
        }
      }

      cursor = response.nextCursor
    } while (cursor)

    return tools
  }

  async callTool(
    skillDirName: string,
    toolName: string,
    args: Record<string, unknown> = {},
  ): Promise<McpCallToolResult> {
    const client = await this.getClient(skillDirName)
    const result = (await client.callTool({
      name: toolName,
      arguments: args,
    })) as CallToolResponse

    const textParts = Array.isArray(result.content)
      ? result.content
          .map((item) => {
            if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
              return item.text
            }
            return stringifyUnknown(item)
          })
          .filter((item) => item.length > 0)
      : []
    const prefix = result.isError ? "[MCP Error] " : ""

    let text: string
    if (textParts.length > 0) {
      text = `${prefix}${textParts.join("\n")}`
    } else if (result.structuredContent === undefined) {
      text = prefix.trimEnd()
    } else {
      text = `${prefix}${stringifyUnknown(result.structuredContent)}`
    }

    return { text, isError: result.isError === true }
  }

  /**
   * 从缓存中移除指定技能的连接并关闭会话，使下一次 getClient 发起全新连接。
   * 同时清除 #pending（超时场景）和 #clients/#transports（连接后 listTools 失败场景）。
   */
  evict(skillDirName: string): void {
    this.#pending.delete(skillDirName)
    const transport = this.#transports.get(skillDirName)
    const client = this.#clients.get(skillDirName)
    this.#clients.delete(skillDirName)
    this.#transports.delete(skillDirName)
    // 异步关闭，不阻塞调用方；失败时静默忽略
    transport?.terminateSession().catch(() => undefined)
    client?.close().catch(() => undefined)
  }

  async closeAll(): Promise<void> {
    const closers: Promise<unknown>[] = []

    for (const [skillDirName, transport] of this.#transports) {
      const client = this.#clients.get(skillDirName)
      closers.push(
        transport.terminateSession().catch(() => undefined),
        client ? client.close().catch(() => undefined) : Promise.resolve(),
      )
    }

    await Promise.allSettled(closers)
    this.#clients.clear()
    this.#transports.clear()
    this.#pending.clear()
  }

  async #connect(skillDirName: string): Promise<Client> {
    try {
      const transport = new StreamableHTTPClientTransport(
        new URL(`/tools/${encodeSkillDirName(skillDirName)}/mcp`, this.registryUrl),
      )
      const client = new Client({
        name: this.#clientName,
        version: this.#clientVersion,
      })

      await client.connect(transport)
      this.#clients.set(skillDirName, client)
      this.#transports.set(skillDirName, transport)
      return client
    } finally {
      this.#pending.delete(skillDirName)
    }
  }
}

function encodeSkillDirName(dirName: string): string {
  return dirName
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/")
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`
}

function normalizeTool(tool: unknown): McpToolInfo | null {
  if (!isRecord(tool)) {
    return null
  }

  const name = typeof tool.name === "string" ? tool.name : ""
  if (!name) {
    return null
  }

  return {
    name,
    description: typeof tool.description === "string" ? tool.description : "",
    inputSchema: isRecord(tool.inputSchema) ? (tool.inputSchema as JsonObject) : {},
  }
}

function stringifyUnknown(value: unknown): string {
  if (typeof value === "string") {
    return value
  }

  if (value === undefined) {
    return ""
  }

  return JSON.stringify(value)
}


import * as Pi from "@mariozechner/pi-coding-agent"
import * as PiAi from "@mariozechner/pi-ai"

export interface PiToolInfo {
  name: string
  description?: string
}

export interface PiSession {
  abort(): Promise<void>
  prompt(text: string, options?: { source?: string }): Promise<void>
  getActiveToolNames(): string[]
  setActiveToolsByName(toolNames: string[]): void
  state: {
    messages: Array<{
      role: string
      content?: unknown[]
    }>
  }
  settingsManager: {
    getTheme(): string
  }
}

export interface PiExtensionUi {
  setStatus(key: string, text: string | undefined): void
}

export interface PiExtensionContext {
  [key: string]: unknown
  hasUI: boolean
  cwd: string
  sessionManager: {
    getEntries(): Array<{ type: string; customType?: string; data?: unknown }>
  }
  ui: PiExtensionUi
}

export interface PiExtensionCommandContext extends PiExtensionContext {}

export interface PiExtensionApi {
  [key: string]: unknown
  on(event: string, handler: (event: any, ctx: PiExtensionContext) => unknown): void
  registerTool(tool: unknown): void
  registerCommand(
    name: string,
    options: {
      description?: string
      handler: (args: string, ctx: PiExtensionCommandContext) => Promise<void> | void
    },
  ): void
  setActiveTools(toolNames: string[]): void
  getAllTools(): PiToolInfo[]
  appendEntry(customType: string, data?: unknown): void
  sendMessage(
    message: {
      customType: string
      content: string
      display: boolean
      details?: unknown
    },
    options?: {
      triggerTurn?: boolean
      deliverAs?: "steer" | "followUp" | "nextTurn"
    },
  ): void
}

export type PiExtensionFactory = (pi: PiExtensionApi) => void

export type PiToolDefinition = {
  name: string
  execute: (...args: any[]) => unknown
}

export type PiModel = unknown

export const createAgentSession = Pi.createAgentSession as unknown as (options: {
  cwd: string
  model?: PiModel
  tools?: Array<{ name: string }>
  customTools?: unknown[]
  resourceLoader?: { reload(): Promise<void> }
  sessionManager?: unknown
}) => Promise<{ session: PiSession }>

export const createCodingTools = Pi.createCodingTools as unknown as (
  cwd: string,
) => Array<{ name: string }>

export const SessionManager = Pi.SessionManager as unknown as {
  inMemory(): unknown
}

const rawPi = Pi as unknown as Record<string, unknown>

export const DefaultResourceLoader = rawPi.DefaultResourceLoader as new (options: {
  cwd: string
  systemPrompt?: string
  extensionFactories?: PiExtensionFactory[]
}) => { reload(): Promise<void> }

export const InteractiveMode = rawPi.InteractiveMode as new (
  session: PiSession,
) => { run(): Promise<void> }

export const runPrintMode = rawPi.runPrintMode as (
  session: PiSession,
  options: {
    mode: "text" | "json"
    initialMessage?: string
    messages?: string[]
  },
) => Promise<void>

export const initTheme = rawPi.initTheme as (
  theme: string,
  interactive: boolean,
) => void

export const getModel = PiAi.getModel as (
  provider: string,
  modelId: string,
) => PiModel

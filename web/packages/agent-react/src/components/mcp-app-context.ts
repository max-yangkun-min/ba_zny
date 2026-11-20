import { createContext } from "react"

export interface McpAppMessage {
  sessionId: string
  sourceId: string
  label: string
  content: string
}

export const McpAppMessageContext = createContext<((message: McpAppMessage) => void) | null>(null)

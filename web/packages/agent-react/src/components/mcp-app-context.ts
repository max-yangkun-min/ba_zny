import { createContext } from "react"
import type { McpAppMessage } from "./mcp-app-types"

export type { McpAppMessage }

export const McpAppMessageContext = createContext<((message: McpAppMessage) => void) | null>(null)

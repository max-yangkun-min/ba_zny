import { lazy } from "react"

export const McpAppFrame = lazy(async () => ({
  default: (await import("./McpAppFrame")).McpAppFrame,
}))

import { lazy } from "react"

export const McpAppCard = lazy(async () => ({
  default: (await import("./McpAppCard")).McpAppCard,
}))

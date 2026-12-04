import { lazy, type ComponentType, type LazyExoticComponent } from "react"
import type { McpAppCardProps } from "./mcp-app-types"

export const McpAppCard: LazyExoticComponent<ComponentType<McpAppCardProps>> = lazy(async () => ({
  default: (await import("./McpAppCard")).McpAppCard,
}))

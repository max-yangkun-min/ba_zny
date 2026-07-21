import { type } from "arktype"

import { ResourceBase } from "./resource-base"

export const McpToolConfig = type({
  "server_url?": "string",
  "command?": "string",
  "args?": "string[]",
  "env?": "Record<string, string>",
})
export type McpToolConfig = typeof McpToolConfig.infer

export const HttpToolConfig = type({
  openapi_json_path: "string",
  "base_url?": "string",
  "auth_header?": "string",
})
export type HttpToolConfig = typeof HttpToolConfig.infer

export const ToolDriver = type("'mcp' | 'http'")
export type ToolDriver = typeof ToolDriver.infer

export const ToolResource = type({
  "...": ResourceBase,
  type: "'tools'",
  subtype: ToolDriver,
  config: "Record<string, unknown>",
})
export type ToolResource = typeof ToolResource.infer

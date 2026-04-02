import { type } from "arktype"

import { ResourceBase } from "./resource-base"

export const AgentDriver = type("'mcp' | 'http'")
export type AgentDriver = typeof AgentDriver.infer

export const AgentResource = type({
  "...": ResourceBase,
  type: "'agent'",
  subtype: AgentDriver,
  config: "Record<string, unknown>",
})
export type AgentResource = typeof AgentResource.infer

import { type } from "arktype"

import { ResourceBase } from "./resource-base"

export const DifyKnowledgeConfig = type({
  base_url: "string",
  api_key: "string",
  kg_name: "string",
})
export type DifyKnowledgeConfig = typeof DifyKnowledgeConfig.infer

export const KnowledgeDriver = type("'dify'")
export type KnowledgeDriver = typeof KnowledgeDriver.infer

export const KnowledgeResource = type({
  "...": ResourceBase,
  type: "'knowledge'",
  subtype: KnowledgeDriver,
  config: "Record<string, unknown>",
})
export type KnowledgeResource = typeof KnowledgeResource.infer

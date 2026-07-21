import { type } from "arktype"

export const ResourceBase = type({
  id: "string",
  name: "string",
  description: "string",
  tags: "string[]",
})
export type ResourceBase = typeof ResourceBase.infer

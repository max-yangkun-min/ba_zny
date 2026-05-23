import { type } from "arktype"

export const SceneStatus = type("'draft' | 'published'")
export type SceneStatus = typeof SceneStatus.infer

export const Scene = type({
  id: "string",
  name: "string",
  description: "string",
  status: SceneStatus,
  skills: "string[]",
  "created_at?": "string",
  "updated_at?": "string",
})
export type Scene = typeof Scene.infer

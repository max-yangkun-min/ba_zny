import { type } from "arktype"

export const EnvVariable = type({
  key: "string",
  value: "string",
  "description?": "string",
  "is_secret?": "boolean",
})
export type EnvVariable = typeof EnvVariable.infer

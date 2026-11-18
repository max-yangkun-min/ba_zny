import { type } from "arktype"
import type { BladeClient } from "@blade-hq/agent-client"

export const ModelOption = type({
  id: "string",
  label: "string",
  "inputModalities?": "string[]",
  "supportsImage?": "boolean",
  "thinkingAvailable?": "boolean",
  "unavailableProviderIds?": "string[]",
  "unavailableModelIds?": "string[]",
  "reasoningLevels?": "string[]",
  "defaultReasoningLevel?": "string",
  /** A model from the user's own service, not one the platform provides. */
  "personal?": "boolean",
})
export type ModelOption = typeof ModelOption.infer

export const ModelsConfig = type({
  default: "string",
  "thinkingAvailable?": "boolean",
  "unavailableProviderIds?": "string[]",
  "unavailableModelIds?": "string[]",
  models: ModelOption.array(),
})

export type ModelsConfig = typeof ModelsConfig.infer

export class ModelsResource {
  constructor(private client: BladeClient) {}

  async getModelsConfig(init?: RequestInit): Promise<ModelsConfig> {
    const data = await this.client.jsonFromInit<unknown>("/api/config/models", init)
    return ModelsConfig.assert(data)
  }
}

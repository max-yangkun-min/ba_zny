import type { BladeClient } from "../blade-client"

export interface ModelOption {
  id: string
  label: string
}

export interface ModelCatalog {
  default: string
  models: ModelOption[]
}

/** Server 可供当前用户选择的模型目录。 */
export class ModelsResource {
  constructor(private client: BladeClient) {}

  list(): Promise<ModelCatalog> {
    return this.client.json("GET", "/api/config/models")
  }
}


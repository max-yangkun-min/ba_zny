import { apiFetch } from "./client"

export interface ModelsConfig {
  default: string
  models: string[]
}

export async function getModelsConfig(init?: RequestInit): Promise<ModelsConfig> {
  return apiFetch("/api/config/models", init)
}

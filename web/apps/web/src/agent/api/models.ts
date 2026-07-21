import { ModelsResource } from "./resources/models"
import { getClient } from "./client"
export * from "./resources/models"
let inst: ModelsResource | null = null
const r = (): ModelsResource => {
  inst ??= new ModelsResource(getClient())
  return inst
}
export const getModelsConfig = (...args: Parameters<ModelsResource["getModelsConfig"]>) => r().getModelsConfig(...args)

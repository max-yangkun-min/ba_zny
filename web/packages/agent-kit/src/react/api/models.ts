import type { ModelsResource } from "../../client/resources/models"
import { getClient } from "./client"
export * from "../../client/resources/models"
const r = (): ModelsResource => getClient().models
export const getModelsConfig = (...args: Parameters<ModelsResource["getModelsConfig"]>) => r().getModelsConfig(...args)

import { GisResource } from "./resources/gis"
import { getClient } from "./client"
export type * from "./resources/gis"
let inst: GisResource | null = null
const r = (): GisResource => {
  inst ??= new GisResource(getClient())
  return inst
}
export const fetchGisState = (...args: Parameters<GisResource["fetchGisState"]>) => r().fetchGisState(...args)
export const fetchRuntimeConfig = (...args: Parameters<GisResource["fetchRuntimeConfig"]>) => r().fetchRuntimeConfig(...args)

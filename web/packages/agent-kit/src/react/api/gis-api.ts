import type { GisResource } from "../../client/resources/gis"
import { getClient } from "./client"
export type * from "../../client/resources/gis"
const r = (): GisResource => getClient().gis
export const fetchGisState = (...args: Parameters<GisResource["fetchGisState"]>) => r().fetchGisState(...args)
export const fetchRuntimeConfig = (...args: Parameters<GisResource["fetchRuntimeConfig"]>) => r().fetchRuntimeConfig(...args)

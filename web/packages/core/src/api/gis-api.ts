import type { GisState, RuntimeConfig } from "../schemas/gis"
import { apiFetch } from "./client"

export async function fetchGisState(
  sessionId: string,
  init?: RequestInit,
): Promise<GisState> {
  return apiFetch(`/api/gis/${sessionId}/state`, init)
}

export async function fetchRuntimeConfig(init?: RequestInit): Promise<RuntimeConfig> {
  return apiFetch("/api/config", init)
}

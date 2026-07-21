import type { GisState, RuntimeConfig } from "../../schemas/gis"
import type { BladeClient } from "@blade-hq/agent-client"

export class GisResource {
  constructor(private client: BladeClient) {}

  fetchGisState(sessionId: string, init?: RequestInit): Promise<GisState> {
    return this.client.jsonFromInit(`/api/gis/${sessionId}/state`, init)
  }

  fetchRuntimeConfig(init?: RequestInit): Promise<RuntimeConfig> {
    return this.client.jsonFromInit("/api/config", init)
  }
}

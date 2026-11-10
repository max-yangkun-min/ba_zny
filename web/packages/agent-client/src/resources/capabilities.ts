import type { BladeClient } from "../blade-client"

/** Display snapshot only. Resource services enforce each actual operation. */
export interface CapabilitySnapshot {
  status: "known" | "unknown"
  capabilities: string[]
  expires_at: string
}
export class CapabilitiesResource {
  constructor(private client: BladeClient) {}
  get(options: { signal?: AbortSignal } = {}): Promise<CapabilitySnapshot> {
    return this.client.jsonFromInit("/api/config/capabilities", options)
  }
}

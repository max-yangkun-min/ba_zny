import type { BladeClient } from "@blade-hq/agent-client"

export interface PreviewUrlItem {
  name: string
  url: string
}

export interface QuickScenario {
  id: number
  name: string
  prompt_template: string
  skills: string[]
  preview_urls: PreviewUrlItem[]
  init_script: string
  icon: string
  created_at: string
  updated_at: string
}

export interface BladeHubScenarioResource {
  resource_id: string
  resource_name: string
  name: string
  description: string
  prompt_template: string
  skills: string[]
  preview_urls: PreviewUrlItem[]
  init_script: string
  icon: string
  raw?: Record<string, unknown>
}

export interface CreateQuickScenarioPayload {
  name: string
  prompt_template?: string
  skills?: string[]
  preview_urls?: PreviewUrlItem[]
  init_script?: string
  icon?: string
}

export interface UpdateQuickScenarioPayload extends CreateQuickScenarioPayload {}

export class ScenariosResource {
  constructor(private client: BladeClient) {}

  listQuickScenarios(init?: RequestInit): Promise<QuickScenario[]> {
    return this.client.jsonFromInit("/api/scenarios", init)
  }

  createQuickScenario(payload: CreateQuickScenarioPayload, init?: RequestInit): Promise<QuickScenario> {
    return this.client.jsonFromInit("/api/scenarios", {
      method: "POST",
      body: JSON.stringify(payload),
      ...init,
    })
  }

  deleteQuickScenario(scenarioId: number, init?: RequestInit): Promise<{ ok: boolean }> {
    return this.client.jsonFromInit(`/api/scenarios/${scenarioId}`, {
      method: "DELETE",
      ...init,
    })
  }

  updateQuickScenario(
    scenarioId: number,
    payload: UpdateQuickScenarioPayload,
    init?: RequestInit,
  ): Promise<QuickScenario> {
    return this.client.jsonFromInit(`/api/scenarios/${scenarioId}`, {
      method: "PUT",
      body: JSON.stringify(payload),
      ...init,
    })
  }

  async listBladeHubScenarioResources(
    limit = 500,
    init?: RequestInit,
  ): Promise<BladeHubScenarioResource[]> {
    const params = new URLSearchParams({ limit: String(limit) })
    const response = await this.client.jsonFromInit<{ items: BladeHubScenarioResource[] }>(
      `/api/skills/scenario-resources?${params}`,
      init,
    )
    return response.items ?? []
  }
}

import { apiFetch } from "./client"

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

export interface UpdateQuickScenarioPayload {
  name: string
  prompt_template?: string
  skills?: string[]
  preview_urls?: PreviewUrlItem[]
  init_script?: string
  icon?: string
}

export async function listQuickScenarios(init?: RequestInit): Promise<QuickScenario[]> {
  return apiFetch("/api/scenarios", init)
}

export async function createQuickScenario(
  payload: CreateQuickScenarioPayload,
  init?: RequestInit,
): Promise<QuickScenario> {
  return apiFetch("/api/scenarios", {
    method: "POST",
    body: JSON.stringify(payload),
    ...init,
  })
}

export async function deleteQuickScenario(scenarioId: number, init?: RequestInit): Promise<{ ok: boolean }> {
  return apiFetch(`/api/scenarios/${scenarioId}`, {
    method: "DELETE",
    ...init,
  })
}

export async function updateQuickScenario(
  scenarioId: number,
  payload: UpdateQuickScenarioPayload,
  init?: RequestInit,
): Promise<QuickScenario> {
  return apiFetch(`/api/scenarios/${scenarioId}`, {
    method: "PUT",
    body: JSON.stringify(payload),
    ...init,
  })
}

export async function listBladeHubScenarioResources(
  limit = 500,
  init?: RequestInit,
): Promise<BladeHubScenarioResource[]> {
  const params = new URLSearchParams({ limit: String(limit) })
  const response = await apiFetch<{ items: BladeHubScenarioResource[] }>(
    `/api/skills/scenario-resources?${params}`,
    init,
  )
  return response.items ?? []
}

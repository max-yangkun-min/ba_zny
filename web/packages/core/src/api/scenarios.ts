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

export interface CreateQuickScenarioPayload {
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

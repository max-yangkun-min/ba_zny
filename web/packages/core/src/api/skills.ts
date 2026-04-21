import type { SkillDetail, SkillSearchResult, SkillStats, SkillSummary } from "../schemas/skill"
import { apiFetch } from "./client"

export interface GlobalSkillStats {
  remote_configured: boolean
  remote_connected: boolean
  installed_skill_count: number
}

export async function listSkills(init?: RequestInit): Promise<SkillSummary[]> {
  return apiFetch("/api/skills", init)
}

export async function listSessionSkills(
  sessionId: string,
  init?: RequestInit,
): Promise<SkillSummary[]> {
  return apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/skills`, init)
}

export async function resyncSkills(
  sessionId: string,
  init?: RequestInit,
): Promise<{ detail?: string; copied: number; removed: number; preserved: number }> {
  return apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/skills:resync`, {
    method: "POST",
    ...init,
  })
}

export async function searchSkills(
  query: string,
  limit = 10,
  init?: RequestInit,
): Promise<SkillSearchResult[]> {
  const params = new URLSearchParams({ q: query, limit: String(limit) })
  const response = await apiFetch<{ results: SkillSearchResult[] }>(
    `/api/skills/search?${params}`,
    init,
  )
  return response.results
}

export async function getSkillStats(sessionId: string, init?: RequestInit): Promise<SkillStats> {
  return apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/skill-stats`, init)
}

export async function getGlobalSkillStats(init?: RequestInit): Promise<GlobalSkillStats> {
  return apiFetch("/api/skill-store/stats", init)
}

export async function getSkill(skillName: string, init?: RequestInit): Promise<SkillDetail> {
  return apiFetch(`/api/skills/${encodeURIComponent(skillName)}`, init)
}

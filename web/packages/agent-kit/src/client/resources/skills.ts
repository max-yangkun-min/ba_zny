import type { PartnerSkillInstallPayload, PartnerSkillInstallResult } from "../../react/schemas/partner-skill"
import type { SkillDetail, SkillSearchResult, SkillStats, SkillSummary } from "../../react/schemas/skill"
import type { BladeClient } from "../blade-client"

export interface GlobalSkillStats {
  remote_configured: boolean
  remote_connected: boolean
  installed_skill_count: number
}

export class SkillsResource {
  constructor(private client: BladeClient) {}

  listSkills(init?: RequestInit): Promise<SkillSummary[]> {
    return this.client.jsonFromInit("/api/skills", init)
  }

  listSessionSkills(sessionId: string, init?: RequestInit): Promise<SkillSummary[]> {
    return this.client.jsonFromInit(`/api/sessions/${encodeURIComponent(sessionId)}/skills`, init)
  }

  resyncSkills(
    sessionId: string,
    init?: RequestInit,
  ): Promise<{ detail?: string; copied: number; removed: number; preserved: number }> {
    return this.client.jsonFromInit(`/api/sessions/${encodeURIComponent(sessionId)}/skills:resync`, {
      method: "POST",
      ...init,
    })
  }

  async searchSkills(query: string, limit = 10, init?: RequestInit): Promise<SkillSearchResult[]> {
    const params = new URLSearchParams({ q: query, limit: String(limit) })
    const response = await this.client.jsonFromInit<{ results: SkillSearchResult[] }>(
      `/api/skills/search?${params}`,
      init,
    )
    return response.results
  }

  getSkillStats(sessionId: string, init?: RequestInit): Promise<SkillStats> {
    return this.client.jsonFromInit(`/api/sessions/${encodeURIComponent(sessionId)}/skill-stats`, init)
  }

  getGlobalSkillStats(init?: RequestInit): Promise<GlobalSkillStats> {
    return this.client.jsonFromInit("/api/skill-store/stats", init)
  }

  getSkill(skillName: string, init?: RequestInit): Promise<SkillDetail> {
    return this.client.jsonFromInit(`/api/skills/${encodeURIComponent(skillName)}`, init)
  }

  installPartnerSkill(
    sessionId: string,
    payload: PartnerSkillInstallPayload,
    init?: RequestInit,
  ): Promise<PartnerSkillInstallResult> {
    return this.client.jsonFromInit(`/api/sessions/${encodeURIComponent(sessionId)}/skills/install`, {
      method: "POST",
      body: JSON.stringify(payload),
      ...init,
    })
  }
}

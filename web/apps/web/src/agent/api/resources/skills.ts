import type {
  PartnerSkillInstallPayload,
  PartnerSkillInstallResult,
  SessionSkillUploadPayload,
  SessionSkillUploadResult,
} from "../../schemas/partner-skill"
import type { SkillDetail, SkillSearchResult, SkillStats, SkillSummary } from "../../schemas/skill"
import type { BladeClient, SessionPlugin, SessionPluginActivation } from "@blade-hq/agent-client/internal"

export interface GlobalSkillStats {
  remote_configured: boolean
  remote_connected: boolean
  installed_skill_count: number
}

export interface InstalledRegistrySkill {
  id: string
  name: string
  display_name?: string | null
  description?: string | null
  is_installed?: boolean
  is_preset?: boolean
  preinstalled?: boolean
  org_display_name?: string | null
  has_tools?: boolean
}

export type StoreSort = "mix" | "installs" | "calls" | "newest"

export interface StoreSkill extends InstalledRegistrySkill {
  is_owner?: boolean
  category?: string | null
  call_count?: number
  recent_call_count?: number
  install_count?: number
  forked_from?: { id: string; display_name: string } | null
}

export interface StoreSkillDetail extends StoreSkill {
  showcase?: { tries: string[] } | null
}

export class SkillsResource {
  constructor(private client: BladeClient) {}

  listSkills(init?: RequestInit): Promise<SkillSummary[]> {
    return this.client.jsonFromInit("/api/skills", init)
  }

  listInstalledRegistrySkills(init?: RequestInit): Promise<InstalledRegistrySkill[]> {
    return this.client.jsonFromInit("/api/skills/installed", init)
  }

  listStoreSkills(
    init?: RequestInit,
    sort?: StoreSort,
  ): Promise<{ skills: StoreSkill[]; total: number; ok: boolean }> {
    const query = sort ? `?sort=${sort}` : ""
    return this.client.jsonFromInit(`/api/skill-store/catalog${query}`, init)
  }

  previewStoreSkill(skillId: string, init?: RequestInit): Promise<StoreSkillDetail> {
    const path = skillId.split("/").map(encodeURIComponent).join("/")
    return this.client.jsonFromInit(`/api/skill-store/preview/${path}`, init)
  }

  installStoreSkill(skillId: string, init?: RequestInit): Promise<{ ok: boolean }> {
    return this.client.jsonFromInit("/api/skill-store/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ skill: skillId }),
      ...init,
    })
  }

  listSessionPlugins(sessionId: string, init?: RequestInit): Promise<{ plugins: SessionPlugin[]; sync_version: number; sync_pending: boolean }> {
    return this.client.sessions.listSessionPlugins(sessionId, init)
  }

  setSessionPluginActivation(
    sessionId: string,
    name: string,
    active: boolean,
    init?: RequestInit,
  ): Promise<{ plugin: SessionPluginActivation; sync_version: number }> {
    return this.client.sessions.setSessionPluginActivation(sessionId, name, active, init)
  }

  listSessionSkills(sessionId: string, init?: RequestInit): Promise<SkillSummary[]> {
    return this.client.jsonFromInit(`/api/sessions/${encodeURIComponent(sessionId)}/skills`, init)
  }

  async searchSkills(query: string, limit = 10, init?: RequestInit, includeBuiltin = true): Promise<SkillSearchResult[]> {
    const params = new URLSearchParams({ q: query, limit: String(limit), include_builtin: String(includeBuiltin) })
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

  uploadSessionSkill(
    sessionId: string,
    payload: SessionSkillUploadPayload,
    init?: RequestInit,
  ): Promise<SessionSkillUploadResult> {
    return this.client.jsonFromInit(`/api/sessions/${encodeURIComponent(sessionId)}/skills:upload`, {
      method: "POST",
      body: JSON.stringify(payload),
      ...init,
    })
  }

  installPartnerSkill(
    sessionId: string,
    payload: PartnerSkillInstallPayload,
    init?: RequestInit,
  ): Promise<PartnerSkillInstallResult> {
    return this.uploadSessionSkill(sessionId, payload, init)
  }
}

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

// 远程 registry 已安装 skill 的最小字段集。
// 后端原样透传 registry 的 /api/me/skills 响应里的 skills 数组。
export interface InstalledRegistrySkill {
  id: string
  name: string
  display_name?: string | null
  description?: string | null
  is_installed?: boolean
  is_preset?: boolean
  preinstalled?: boolean
  org_display_name?: string | null
  // True 表示该 skill 自带 tools.py（代码型）。旧版 bh 不返回此字段时为 undefined。
  has_tools?: boolean
}

export interface WorkflowSummary {
  name: string
  display_name?: string | null
  description?: string | null
  kind?: string
  inputs?: {
    name: string
    description?: string | null
    required?: boolean
    /** flow.json 原样的 JSON 默认值(0 / false / "" 都合法) */
    default?: unknown
  }[]
}

export class SkillsResource {
  constructor(private client: BladeClient) {}

  listSkills(init?: RequestInit): Promise<SkillSummary[]> {
    return this.client.jsonFromInit("/api/skills", init)
  }

  listInstalledRegistrySkills(init?: RequestInit): Promise<InstalledRegistrySkill[]> {
    return this.client.jsonFromInit("/api/skills/installed", init)
  }

  /** 技能商店可见技能（含未安装，条目带 is_installed）+ 商店总数，导航「技能」页用。
   * ok=false 表示商店没拿到结果（凭证缺失/上游失败），要展示错误态而不是空商店。 */
  listStoreSkills(
    init?: RequestInit,
  ): Promise<{ skills: InstalledRegistrySkill[]; total: number; ok: boolean }> {
    return this.client.jsonFromInit("/api/skill-store/catalog", init)
  }

  /** 用户级安装（hub star），技能页"安装并使用"用，不依赖会话。 */
  installStoreSkill(skillId: string, init?: RequestInit): Promise<{ ok: boolean }> {
    return this.client.jsonFromInit("/api/skill-store/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ skill: skillId }),
      ...init,
    })
  }

  /** 会话已安装的工作流(本地资源仓,不等 Hub);供 / 菜单。 */
  listSessionWorkflows(sessionId: string, init?: RequestInit): Promise<{ workflows: WorkflowSummary[] }> {
    return this.client.jsonFromInit(`/api/sessions/${encodeURIComponent(sessionId)}/workflows`, init)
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

  /** 首页(无会话):Hub 上已安装的工作流。 */
  listWorkflows(init?: RequestInit): Promise<{ workflows: WorkflowSummary[] }> {
    return this.client.jsonFromInit("/api/workflows", init)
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

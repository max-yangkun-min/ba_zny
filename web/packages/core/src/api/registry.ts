import { apiFetch, apiFetchText } from "./client"
import type { AgentResource } from "../schemas/studio/agent"
import type { DatabaseResource } from "../schemas/studio/database"
import type { ToolResource } from "../schemas/studio/tool"
import type { KnowledgeResource } from "../schemas/studio/knowledge"

export const REGISTRY_PREFIX = "/api-registry"

/**
 * Map API resource type → frontend schema type.
 * The skill_registry unified API uses "datasource" / "tool" / "knowledgebase" / "scenario",
 * while the frontend schemas expect "data" / "tools" / "knowledge" / "agent".
 */
const API_TO_FRONTEND_TYPE: Record<string, string> = {
  tool: "tools",
  datasource: "data",
  knowledgebase: "knowledge",
  agent: "agent",
}

type RawResourceResponse = {
  id: number | string
  type: string
  subtype: string
  driver?: string | null
  name: string
  description: string
  tags: string[]
  config: Record<string, unknown>
  status?: string | null
  status_message?: string | null
  last_checked_at?: string | null
  extra?: Record<string, unknown>
  capabilities?: string[]
  actions?: unknown[]
  created_at?: string
  updated_at?: string
  [key: string]: unknown
}

type PaginatedResponse = { items: RawResourceResponse[]; total: number }

export function normalizeResource<T extends Record<string, unknown>>(
  raw: RawResourceResponse,
): T {
  return {
    ...raw,
    id: String(raw.id),
    type: API_TO_FRONTEND_TYPE[raw.type] ?? raw.type,
  } as unknown as T
}

export function createResourceApi<T extends Record<string, unknown>>(apiType: string) {
  return {
    list(init?: RequestInit): Promise<T[]> {
      return apiFetch<PaginatedResponse>(
        `${REGISTRY_PREFIX}/resources?type=${apiType}`,
        init,
      ).then((response) => (response.items ?? []).map((item) => normalizeResource<T>(item)))
    },
    get(id: string, init?: RequestInit): Promise<T> {
      return apiFetch<RawResourceResponse>(
        `${REGISTRY_PREFIX}/resources/${encodeURIComponent(id)}`,
        init,
      ).then((item) => normalizeResource<T>(item))
    },
    create(data: Partial<T>, init?: RequestInit): Promise<T> {
      return apiFetch(`${REGISTRY_PREFIX}/resources`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
        ...init,
      })
    },
    update(id: string, data: Partial<T>, init?: RequestInit): Promise<T> {
      return apiFetch(`${REGISTRY_PREFIX}/resources/${encodeURIComponent(id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
        ...init,
      })
    },
    async delete(id: string, init?: RequestInit): Promise<void> {
      await apiFetchText(`${REGISTRY_PREFIX}/resources/${encodeURIComponent(id)}`, {
        method: "DELETE",
        ...init,
      })
    },
  }
}

export const databaseApi = createResourceApi<DatabaseResource>("datasource")
export const toolApi = createResourceApi<ToolResource>("tool")
export const knowledgeApi = createResourceApi<KnowledgeResource>("knowledgebase")
export const agentApi = createResourceApi<AgentResource>("agent")

export type SkillOrgOption = {
  id: string
  display_name: string
  kind: "personal" | "org"
  is_mine: boolean
}

export type SkillOrgListResponse = {
  orgs: string[]
  org_options?: SkillOrgOption[]
}

export function listSkillOrgs(): Promise<SkillOrgListResponse> {
  return apiFetch(`${REGISTRY_PREFIX}/skills/orgs`)
}

export function publishSkill(
  sessionId: string,
  org: string,
  version: string,
): Promise<{ success: boolean; skill_id: string; version: string }> {
  return apiFetch(`/api/sessions/${encodeURIComponent(sessionId)}/skill-publish`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ org, version }),
  })
}

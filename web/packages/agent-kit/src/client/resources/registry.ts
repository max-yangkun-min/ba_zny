import type { AgentResource } from "../../react/schemas/studio/agent"
import type { DatabaseResource } from "../../react/schemas/studio/database"
import type { KnowledgeResource } from "../../react/schemas/studio/knowledge"
import type { ToolResource } from "../../react/schemas/studio/tool"
import type { BladeClient } from "../blade-client"

export const REGISTRY_PREFIX = "/api-registry"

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

export function normalizeResource<T extends Record<string, unknown>>(raw: RawResourceResponse): T {
  return {
    ...raw,
    id: String(raw.id),
    type: API_TO_FRONTEND_TYPE[raw.type] ?? raw.type,
  } as unknown as T
}

export type ResourceApi<T extends Record<string, unknown>> = {
  list(init?: RequestInit): Promise<T[]>
  get(id: string, init?: RequestInit): Promise<T>
  create(data: Partial<T>, init?: RequestInit): Promise<T>
  update(id: string, data: Partial<T>, init?: RequestInit): Promise<T>
  delete(id: string, init?: RequestInit): Promise<void>
}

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

export class RegistryResource {
  readonly databaseApi: ResourceApi<DatabaseResource>
  readonly toolApi: ResourceApi<ToolResource>
  readonly knowledgeApi: ResourceApi<KnowledgeResource>
  readonly agentApi: ResourceApi<AgentResource>

  constructor(private client: BladeClient) {
    this.databaseApi = this.createResourceApi<DatabaseResource>("datasource")
    this.toolApi = this.createResourceApi<ToolResource>("tool")
    this.knowledgeApi = this.createResourceApi<KnowledgeResource>("knowledgebase")
    this.agentApi = this.createResourceApi<AgentResource>("agent")
  }

  createResourceApi<T extends Record<string, unknown>>(apiType: string): ResourceApi<T> {
    return {
      list: (init?: RequestInit) =>
        this.client
          .jsonFromInit<PaginatedResponse>(`${REGISTRY_PREFIX}/resources?type=${apiType}`, init)
          .then((response) => (response.items ?? []).map((item) => normalizeResource<T>(item))),
      get: (id: string, init?: RequestInit) =>
        this.client
          .jsonFromInit<RawResourceResponse>(`${REGISTRY_PREFIX}/resources/${encodeURIComponent(id)}`, init)
          .then((item) => normalizeResource<T>(item)),
      create: (data: Partial<T>, init?: RequestInit) =>
        this.client.jsonFromInit(`${REGISTRY_PREFIX}/resources`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(data),
          ...init,
        }),
      update: (id: string, data: Partial<T>, init?: RequestInit) =>
        this.client.jsonFromInit(`${REGISTRY_PREFIX}/resources/${encodeURIComponent(id)}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(data),
          ...init,
        }),
      delete: async (id: string, init?: RequestInit) => {
        await this.client.textFromInit(`${REGISTRY_PREFIX}/resources/${encodeURIComponent(id)}`, {
          method: "DELETE",
          ...init,
        })
      },
    }
  }

  listSkillOrgs(): Promise<SkillOrgListResponse> {
    return this.client.json("GET", `${REGISTRY_PREFIX}/skills/orgs`)
  }

  publishSkill(
    sessionId: string,
    org: string,
    version: string,
  ): Promise<{ success: boolean; skill_id: string; version: string }> {
    return this.client.json("POST", `/api/sessions/${encodeURIComponent(sessionId)}/skill-publish`, {
      org,
      version,
    })
  }
}

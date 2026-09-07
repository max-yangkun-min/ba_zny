import type { AgentResource } from "../../schemas/studio/agent"
import type { DatabaseResource } from "../../schemas/studio/database"
import type { KnowledgeBase, KnowledgeBaseDocument } from "../../schemas/knowledge-base"
import type { ToolResource } from "../../schemas/studio/tool"
import type { BladeClient } from "@blade-hq/agent-client"

export const REGISTRY_PREFIX = "/api-registry"

const API_TO_FRONTEND_TYPE: Record<string, string> = {
  tool: "tools",
  datasource: "data",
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

// bh 现在直接返回数组；契约文档写的是 {items}。两种都收，免得联调时因包装差异整个 @ 菜单静默为空。
type KnowledgeBaseListResponse = KnowledgeBase[] | { items?: KnowledgeBase[] }

/** 知识库走 blade_hub `/api/kb`。list=自己的+已安装（@ 联想同口径），
 * listMarket=市场上架的库，install=安装（收藏）市场库。 */
export type KnowledgeBaseApi = {
  list(init?: RequestInit): Promise<KnowledgeBase[]>
  listMarket(init?: RequestInit): Promise<KnowledgeBase[]>
  install(id: number, init?: RequestInit): Promise<void>
  get(id: number, init?: RequestInit): Promise<KnowledgeBase>
  listDocuments(id: number, init?: RequestInit): Promise<KnowledgeBaseDocument[]>
  upload(id: number, files: File[]): Promise<KnowledgeBaseDocument[]>
  refreshDocument(id: number, docId: number): Promise<unknown>
  deleteDocument(id: number, docId: number): Promise<void>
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
  readonly knowledgeApi: KnowledgeBaseApi
  readonly agentApi: ResourceApi<AgentResource>

  constructor(private client: BladeClient) {
    this.databaseApi = this.createResourceApi<DatabaseResource>("datasource")
    this.toolApi = this.createResourceApi<ToolResource>("tool")
    const parseKbList = (response: KnowledgeBaseListResponse) =>
      (Array.isArray(response) ? response : (response?.items ?? [])).filter(
        (item) => typeof item?.id === "number",
      )
    this.knowledgeApi = {
      list: (init?: RequestInit) =>
        this.client
          .jsonFromInit<KnowledgeBaseListResponse>(`${REGISTRY_PREFIX}/kb`, init)
          .then(parseKbList),
      listMarket: (init?: RequestInit) =>
        this.client
          .jsonFromInit<KnowledgeBaseListResponse>(`${REGISTRY_PREFIX}/kb?scope=market`, init)
          .then(parseKbList),
      install: (id: number, init?: RequestInit) =>
        this.client
          .jsonFromInit<{ ok: boolean }>(`${REGISTRY_PREFIX}/kb/${id}/install`, {
            method: "POST",
            ...init,
          })
          .then(() => undefined),
      get: (id: number, init?: RequestInit) =>
        this.client.jsonFromInit<KnowledgeBase>(`${REGISTRY_PREFIX}/kb/${id}`, init),
      listDocuments: (id: number, init?: RequestInit) =>
        this.client.jsonFromInit<KnowledgeBaseDocument[]>(
          `${REGISTRY_PREFIX}/kb/${id}/documents`,
          init,
        ),
      upload: (id: number, files: File[]) => {
        const form = new FormData()
        for (const file of files) form.append("files", file)
        return this.client.jsonFromInit<KnowledgeBaseDocument[]>(
          `${REGISTRY_PREFIX}/kb/${id}/upload`,
          { method: "POST", body: form },
        )
      },
      refreshDocument: (id: number, docId: number) =>
        // 上游可能返回 202/204，正文不保证是 JSON——只关心成功信号。
        this.client
          .textFromInit(`${REGISTRY_PREFIX}/kb/${id}/documents/${docId}/refresh`, {
            method: "POST",
          })
          .then(() => undefined),
      deleteDocument: (id: number, docId: number) =>
        this.client
          .jsonFromInit<{ ok: boolean }>(`${REGISTRY_PREFIX}/kb/${id}/documents/${docId}`, {
            method: "DELETE",
          })
          .then(() => undefined),
    }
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
  ): Promise<{ success: boolean; skill_id: string }> {
    // main-only：发布只传 org，内容同步到 main，不再有版本号。
    return this.client.json("POST", `/api/sessions/${encodeURIComponent(sessionId)}/skill-publish`, {
      org,
    })
  }
}

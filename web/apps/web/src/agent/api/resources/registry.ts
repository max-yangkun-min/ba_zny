import type { AgentResource } from "../../schemas/studio/agent"
import type { DatabaseResource } from "../../schemas/studio/database"
import type {
  KnowledgeBase,
  KnowledgeBaseDocument,
  KnowledgeBasePlatform,
  KnowledgeBaseSettings,
  KnowledgeBaseSettingsInput,
  NetdiskFileItem,
  NetdiskImportResult,
  NetdiskRefreshSummary,
} from "../../schemas/knowledge-base"
import type { ToolResource } from "../../schemas/studio/tool"
import type { BladeClient } from "@blade-hq/agent-client"

export const REGISTRY_PREFIX = "/api/registry"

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
  listPlatforms(init?: RequestInit): Promise<KnowledgeBasePlatform[]>
  install(id: number, init?: RequestInit): Promise<void>
  uninstall(id: number, init?: RequestInit): Promise<void>
  get(id: number, init?: RequestInit): Promise<KnowledgeBase>
  create(settings: KnowledgeBaseSettingsInput): Promise<KnowledgeBase>
  update(id: number, settings: Partial<KnowledgeBaseSettings>): Promise<KnowledgeBase>
  remove(id: number): Promise<void>
  publish(id: number): Promise<void>
  unpublish(id: number): Promise<void>
  listDocuments(id: number, init?: RequestInit): Promise<KnowledgeBaseDocument[]>
  upload(id: number, files: File[]): Promise<KnowledgeBaseDocument[]>
  refreshDocument(id: number, docId: number): Promise<{ status?: string }>
  reindexDocument(id: number, docId: number): Promise<unknown>
  deleteDocument(id: number, docId: number): Promise<void>
  listNetdiskFiles(path: string, init?: RequestInit): Promise<{ path: string; items: NetdiskFileItem[] }>
  importFromNetdisk(id: number, paths: string[]): Promise<NetdiskImportResult>
  refreshFromNetdisk(id: number): Promise<NetdiskRefreshSummary>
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
      listPlatforms: (init?: RequestInit) =>
        this.client.jsonFromInit<KnowledgeBasePlatform[]>(
          `${REGISTRY_PREFIX}/kb/platforms`,
          init,
        ),
      install: (id: number, init?: RequestInit) =>
        this.client
          .jsonFromInit<{ ok: boolean }>(`${REGISTRY_PREFIX}/kb/${id}/install`, {
            method: "POST",
            ...init,
          })
          .then(() => undefined),
      uninstall: (id: number, init?: RequestInit) =>
        this.client
          .jsonFromInit<{ ok: boolean }>(`${REGISTRY_PREFIX}/kb/${id}/install`, {
            method: "DELETE",
            ...init,
          })
          .then(() => undefined),
      get: (id: number, init?: RequestInit) =>
        this.client.jsonFromInit<KnowledgeBase>(`${REGISTRY_PREFIX}/kb/${id}`, init),
      create: (settings: KnowledgeBaseSettingsInput) =>
        this.client.jsonFromInit<KnowledgeBase>(`${REGISTRY_PREFIX}/kb`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(settings),
        }),
      update: (id: number, settings: Partial<KnowledgeBaseSettings>) =>
        this.client.jsonFromInit<KnowledgeBase>(`${REGISTRY_PREFIX}/kb/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(settings),
        }),
      remove: (id: number) =>
        // 上游 204 无响应体，不能按 JSON 解析。
        this.client
          .textFromInit(`${REGISTRY_PREFIX}/kb/${id}`, { method: "DELETE" })
          .then(() => undefined),
      publish: (id: number) =>
        this.client
          .textFromInit(`${REGISTRY_PREFIX}/kb/${id}/publish`, { method: "POST" })
          .then(() => undefined),
      unpublish: (id: number) =>
        this.client
          .textFromInit(`${REGISTRY_PREFIX}/kb/${id}/unpublish`, { method: "POST" })
          .then(() => undefined),
      listDocuments: async (id: number, init?: RequestInit) => {
        const documents: KnowledgeBaseDocument[] = []
        const limit = 200
        for (let offset = 0; ; offset += limit) {
          const page = await this.client.jsonFromInit<KnowledgeBaseDocument[]>(
            `${REGISTRY_PREFIX}/kb/${id}/documents?offset=${offset}&limit=${limit}`, init,
          )
          documents.push(...page)
          if (page.length < limit) return documents
        }
      },
      upload: (id: number, files: File[]) => {
        const form = new FormData()
        for (const file of files) form.append("files", file)
        return this.client.jsonFromInit<KnowledgeBaseDocument[]>(
          `${REGISTRY_PREFIX}/kb/${id}/upload`,
          { method: "POST", body: form },
        )
      },
      refreshDocument: (id: number, docId: number) =>
        // bh 返回 RefreshOut {status: queued|unchanged|source_missing}，三种结果提示不同。
        this.client.jsonFromInit<{ status?: string }>(
          `${REGISTRY_PREFIX}/kb/${id}/documents/${docId}/refresh`,
          { method: "POST" },
        ),
      reindexDocument: (id: number, docId: number) =>
        this.client
          .textFromInit(`${REGISTRY_PREFIX}/kb/${id}/documents/${docId}/reindex`, {
            method: "POST",
          })
          .then(() => undefined),
      deleteDocument: (id: number, docId: number) =>
        this.client
          .jsonFromInit<{ ok: boolean }>(`${REGISTRY_PREFIX}/kb/${id}/documents/${docId}`, {
            method: "DELETE",
          })
          .then(() => undefined),
      listNetdiskFiles: (path: string, init?: RequestInit) =>
        this.client.jsonFromInit<{ path: string; items: NetdiskFileItem[] }>(
          `${REGISTRY_PREFIX}/kb/bos/files?path=${encodeURIComponent(path)}`,
          init,
        ),
      importFromNetdisk: (id: number, paths: string[]) =>
        this.client.jsonFromInit<NetdiskImportResult>(
          `${REGISTRY_PREFIX}/kb/${id}/documents/from-bos`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ paths }),
          },
        ),
      refreshFromNetdisk: (id: number) =>
        this.client.jsonFromInit<NetdiskRefreshSummary>(`${REGISTRY_PREFIX}/kb/${id}/refresh`, {
          method: "POST",
        }),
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
    return this.client.json("POST", `/api/sessions/${encodeURIComponent(sessionId)}/skill-publish`, {
      org,
    })
  }
}

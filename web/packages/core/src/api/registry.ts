import { apiFetch, apiFetchText } from "./client"
import type { AgentResource } from "../schemas/studio/agent"
import type { DatabaseResource } from "../schemas/studio/database"
import type { ToolResource } from "../schemas/studio/tool"
import type { KnowledgeResource } from "../schemas/studio/knowledge"

export const REGISTRY_PREFIX = "/api-registry"

type RawRegistryResource = {
  id: number | string
  name: string
  description: string
  tags?: string | string[]
  config_json?: string | null
  [key: string]: unknown
}

function parseResourceTags(value: string | string[] | undefined): string[] {
  if (!value) return []
  if (Array.isArray(value)) {
    return value
      .filter((tag): tag is string => typeof tag === "string")
      .map((tag) => tag.trim())
      .filter(Boolean)
  }
  return value
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean)
}

function parseResourceConfig(
  value: string | Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  if (!value) return {}
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value)
      return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {}
    } catch {
      return {}
    }
  }
  return value
}

export function normalizeResource<T extends Record<string, unknown>>(raw: RawRegistryResource): T {
  const { config_json: _, ...rest } = raw
  return {
    ...rest,
    id: String(raw.id),
    tags: parseResourceTags(raw.tags),
    config: parseResourceConfig(raw.config_json),
  } as unknown as T
}

type PaginatedResponse<T> = { items: T[]; total: number }

function extractItems<T>(response: unknown): T[] {
  if (Array.isArray(response)) return response
  if (response && typeof response === "object" && "items" in response) {
    const paginated = response as PaginatedResponse<T>
    return Array.isArray(paginated.items) ? paginated.items : []
  }
  return []
}

export function createResourceApi<T, R = T>(
  resourcePath: string,
  normalize?: (raw: R) => T,
) {
  return {
    list(init?: RequestInit): Promise<T[]> {
      if (normalize) {
        return apiFetch<unknown>(`${REGISTRY_PREFIX}${resourcePath}`, init).then((response) => {
          const items = extractItems<R>(response)
          return items.map((item) => normalize(item))
        })
      }
      return apiFetch<unknown>(`${REGISTRY_PREFIX}${resourcePath}`, init).then(
        (response) => extractItems<T>(response),
      )
    },
    get(id: string, init?: RequestInit): Promise<T> {
      if (normalize) {
        return apiFetch<R>(
          `${REGISTRY_PREFIX}${resourcePath}/${encodeURIComponent(id)}`,
          init,
        ).then((item) => normalize(item))
      }
      return apiFetch<T>(`${REGISTRY_PREFIX}${resourcePath}/${encodeURIComponent(id)}`, init)
    },
    create(data: T, init?: RequestInit): Promise<T> {
      return apiFetch(`${REGISTRY_PREFIX}${resourcePath}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
        ...init,
      })
    },
    update(id: string, data: Partial<T>, init?: RequestInit): Promise<T> {
      return apiFetch(`${REGISTRY_PREFIX}${resourcePath}/${encodeURIComponent(id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
        ...init,
      })
    },
    async delete(id: string, init?: RequestInit): Promise<void> {
      await apiFetchText(`${REGISTRY_PREFIX}${resourcePath}/${encodeURIComponent(id)}`, {
        method: "DELETE",
        ...init,
      })
    },
  }
}

export const databaseApi = createResourceApi<DatabaseResource, RawRegistryResource>(
  "/data-sources",
  (raw) => normalizeResource<DatabaseResource>(raw),
)
export const toolApi = createResourceApi<ToolResource, RawRegistryResource>(
  "/tools/providers",
  (raw) => normalizeResource<ToolResource>(raw),
)
export const knowledgeApi = createResourceApi<KnowledgeResource, RawRegistryResource>(
  "/knowledge-bases",
  (raw) => normalizeResource<KnowledgeResource>(raw),
)
export const agentApi = createResourceApi<AgentResource, RawRegistryResource>(
  "/agents",
  (raw) => normalizeResource<AgentResource>(raw),
)
export const sceneApi = createResourceApi<unknown, RawRegistryResource>("/scenarios")
export const envApi = createResourceApi<unknown>("/resources/env") // TODO: 待对齐 skill_registry 的实际路径与返回结构

import { apiFetch, apiFetchText } from "./client"

export const REGISTRY_PREFIX = "/api-registry"

export function createResourceApi<T>(resourcePath: string) {
  return {
    list(init?: RequestInit): Promise<T[]> {
      return apiFetch(`${REGISTRY_PREFIX}${resourcePath}`, init)
    },
    get(id: string, init?: RequestInit): Promise<T> {
      return apiFetch(`${REGISTRY_PREFIX}${resourcePath}/${encodeURIComponent(id)}`, init)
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

export const databaseApi = createResourceApi<unknown>("/resources/databases") // TODO: 待对齐 skill_registry 的实际路径与返回结构
export const toolApi = createResourceApi<unknown>("/resources/tools") // TODO: 待对齐 skill_registry 的实际路径与返回结构
export const knowledgeApi = createResourceApi<unknown>("/resources/knowledge") // TODO: 待对齐 skill_registry 的实际路径与返回结构
export const agentApi = createResourceApi<unknown>("/resources/agents") // TODO: 待对齐 skill_registry 的实际路径与返回结构
export const sceneApi = createResourceApi<unknown>("/resources/scenes") // TODO: 待对齐 skill_registry 的实际路径与返回结构
export const envApi = createResourceApi<unknown>("/resources/env") // TODO: 待对齐 skill_registry 的实际路径与返回结构

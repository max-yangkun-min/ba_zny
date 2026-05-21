import { apiFetch } from "./client"

export interface ApiKeyPublic {
  id: string
  name: string
  masked: string
  created_at: string
  last_used_at: string | null
}

export interface ApiKeyCreateResponse {
  key: ApiKeyPublic
  plaintext: string
}

export async function listApiKeys(): Promise<ApiKeyPublic[]> {
  return apiFetch<ApiKeyPublic[]>("/api/user/api-keys/")
}

export async function createApiKey(name: string): Promise<ApiKeyCreateResponse> {
  return apiFetch<ApiKeyCreateResponse>("/api/user/api-keys/", {
    method: "POST",
    body: JSON.stringify({ name }),
  })
}

export async function renameApiKey(id: string, name: string): Promise<ApiKeyPublic> {
  return apiFetch<ApiKeyPublic>(`/api/user/api-keys/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify({ name }),
  })
}

export async function deleteApiKey(id: string): Promise<void> {
  await apiFetch(`/api/user/api-keys/${encodeURIComponent(id)}`, {
    method: "DELETE",
  })
}

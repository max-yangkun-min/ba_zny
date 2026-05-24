import type { BladeClient } from "../blade-client"

export interface ApiKeyPublic {
  id: string
  name: string
  masked: string
  created_at: string
  last_used_at: string | null
  /**
   * 完整 key 原文。后端按 #761 设计存明文，支持反复获取；存量 hash-only 行为 null。
   */
  plaintext: string | null
}

export interface ApiKeyCreateResponse {
  key: ApiKeyPublic
  plaintext: string
}

export class ApiKeysResource {
  constructor(private client: BladeClient) {}

  listApiKeys(): Promise<ApiKeyPublic[]> {
    return this.client.json("GET", "/api/user/api-keys/")
  }

  createApiKey(name: string): Promise<ApiKeyCreateResponse> {
    return this.client.json("POST", "/api/user/api-keys/", { name })
  }

  renameApiKey(id: string, name: string): Promise<ApiKeyPublic> {
    return this.client.json("PATCH", `/api/user/api-keys/${encodeURIComponent(id)}`, { name })
  }

  async deleteApiKey(id: string): Promise<void> {
    await this.client.json("DELETE", `/api/user/api-keys/${encodeURIComponent(id)}`)
  }
}

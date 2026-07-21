import { BladeApiError } from "@blade-hq/agent-client"
import type { BladeClient } from "@blade-hq/agent-client"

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
  /**
   * 只读行（如经 bo 经纪人下发的 GIT_ACCESS_TOKEN）：UI 只给复制，不给改名/撤销。
   */
  readonly?: boolean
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
    try {
      await this.client.json("DELETE", `/api/user/api-keys/${encodeURIComponent(id)}`)
    } catch (err) {
      if (err instanceof BladeApiError) {
        const detail = await readErrorDetail(err.response)
        if (detail) {
          throw new Error(detail)
        }
      }
      throw err
    }
  }
}

async function readErrorDetail(response: Response): Promise<string | null> {
  try {
    const data = await response.clone().json()
    const detail = data?.detail
    return typeof detail === "string" && detail.trim() ? detail : null
  } catch {
    return null
  }
}

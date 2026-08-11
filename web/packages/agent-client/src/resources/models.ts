import type { BladeClient } from "../blade-client"

export interface ModelOption {
  id: string
  label: string
}

export interface ModelCatalog {
  default: string
  models: ModelOption[]
  /**
   * 平台默认模型服务的 OpenAI 兼容地址（Server ≥ 提供 `baseUrl` 的版本才有，否则为空）。
   * 自建应用可以带用户的 PAT 直接调它，不必让用户自己填地址——网关端口各部署不同，
   * 推算不出来。
   */
  baseUrl?: string
}

/** Server 可供当前用户选择的模型目录。 */
export class ModelsResource {
  constructor(private client: BladeClient) {}

  list(): Promise<ModelCatalog> {
    return this.client.json("GET", "/api/config/models")
  }
}

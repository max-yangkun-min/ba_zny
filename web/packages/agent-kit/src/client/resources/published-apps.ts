import type { PublishedApp, UnpublishAppResponse } from "../../react/schemas/published-apps"
import { PublishedAppListResponse, UnpublishAppResponse as UnpublishAppResponseSchema } from "../../react/schemas/published-apps"
import type { BladeClient } from "../blade-client"

export class PublishedAppsResource {
  constructor(private client: BladeClient) {}

  async listPublishedApps(): Promise<PublishedApp[]> {
    const data = await this.client.json<unknown>("GET", "/api/published-apps")
    return PublishedAppListResponse.assert(data).items
  }

  async unpublishApp(sessionId: string, appName?: string): Promise<UnpublishAppResponse> {
    const params = appName ? `?app_name=${encodeURIComponent(appName)}` : ""
    const data = await this.client.json<unknown>(
      "DELETE",
      `/api/published-apps/${encodeURIComponent(sessionId)}${params}`,
    )
    return UnpublishAppResponseSchema.assert(data)
  }
}

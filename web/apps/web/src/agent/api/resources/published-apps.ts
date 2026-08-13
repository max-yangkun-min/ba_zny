import type { PublishedApp, UnpublishAppResponse } from "../../schemas/published-apps"
import { PublishedAppListResponse, UnpublishAppResponse as UnpublishAppResponseSchema } from "../../schemas/published-apps"
import type { BladeClient } from "@blade-hq/agent-client"

export class PublishedAppsResource {
  constructor(private client: BladeClient) {}

  async listPublishedApps(): Promise<PublishedApp[]> {
    const data = await this.client.json<unknown>("GET", "/api/published-apps")
    return PublishedAppListResponse.assert(data).items
  }

  async getAnalyticsSummary(appId: string): Promise<{
    app_id: string
    period_days: number
    page_views: number
    visitors: number
    first_seen_at: string | null
    last_seen_at: string | null
  }> {
    return this.client.json("GET", `/api/published-apps/${encodeURIComponent(appId)}/analytics/summary`)
  }

  async getAnalyticsTimeseries(appId: string, days = 7): Promise<{
    app_id: string
    days: number
    items: Array<{ date: string; page_views: number; visitors: number }>
  }> {
    return this.client.json("GET", `/api/published-apps/${encodeURIComponent(appId)}/analytics/timeseries?days=${days}`)
  }

  async unpublishApp(
    sessionId: string,
    appName?: string,
    deploymentSource: PublishedApp["deployment_source"] = "legacy",
  ): Promise<UnpublishAppResponse> {
    const params = appName ? `?app_name=${encodeURIComponent(appName)}` : ""
    const path = deploymentSource === "blade_os"
      ? `/api/deploy-to-os/${encodeURIComponent(sessionId)}${params}`
      : `/api/published-apps/${encodeURIComponent(sessionId)}${params}`
    const data = await this.client.json<unknown>("DELETE", path)
    return UnpublishAppResponseSchema.assert(data)
  }
}

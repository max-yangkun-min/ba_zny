import { apiFetch } from "./client"

export interface SiteVisitsSettings {
  /** Chat 顶部统计条是否展示。访问记录始终开启，不受它影响。 */
  visible: boolean
}

export function getSiteVisitsSettings(): Promise<SiteVisitsSettings> {
  return apiFetch<SiteVisitsSettings>("/api/admin/site-visits")
}

export function updateSiteVisitsSettings(input: SiteVisitsSettings): Promise<SiteVisitsSettings> {
  return apiFetch<SiteVisitsSettings>("/api/admin/site-visits", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  })
}

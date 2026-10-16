import { apiFetch } from "./client"

export interface SiteVisitsSettings {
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

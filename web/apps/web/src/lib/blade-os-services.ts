import { apiFetchResponse } from "@/agent"
import { platformServiceUrl, usePlatformServiceUrl } from "@/lib/platform-endpoints"

export interface OnlineServicesSummary {
  configured: boolean
  online: number
  total: number
  onlineProjectIds: string[]
}

const DEFAULT_ONLINE_SUMMARY: OnlineServicesSummary = {
  configured: false,
  online: 0,
  total: 0,
  onlineProjectIds: [],
}

const SERVICE_MANAGER_PATH = "/#open-app?id=service-manager"

export const ONLINE_SERVICES_QUERY_KEY = ["agent-board", "online-services-summary"]

export async function fetchOnlineServicesSummary(): Promise<OnlineServicesSummary> {
  const resp = await apiFetchResponse("/api/published-apps/online-summary")
  if (!resp.ok) return DEFAULT_ONLINE_SUMMARY
  const data: unknown = await resp.json()
  if (!data || typeof data !== "object") return DEFAULT_ONLINE_SUMMARY
  const record = data as Record<string, unknown>
  return {
    configured: record.configured === true,
    online: typeof record.online === "number" ? record.online : 0,
    total: typeof record.total === "number" ? record.total : 0,
    onlineProjectIds: Array.isArray(record.online_project_ids)
      ? record.online_project_ids.filter((id): id is string => typeof id === "string")
      : [],
  }
}

export function useBladeOsServiceManagerUrl(): string | null {
  return usePlatformServiceUrl("os", SERVICE_MANAGER_PATH)
}

export function bladeOsServiceManagerUrl(): string | null {
  return platformServiceUrl("os", SERVICE_MANAGER_PATH)
}

export function openBladeOsServiceManager(url = bladeOsServiceManagerUrl()): boolean {
  if (!url) return false
  window.open(url, "_blank", "noopener,noreferrer")
  return true
}

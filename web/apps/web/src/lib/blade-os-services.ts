import { apiFetchResponse } from "@/agent"
import { platformServiceUrl, usePlatformServiceUrl } from "@/lib/platform-endpoints"

export interface OnlineServicesSummary {
  configured: boolean
  online: number
  total: number
  // 哪些"软件工厂项目"当前有部署到 blade-os 且在线的服务（project.id 转成
  // 字符串）——只有这次改动之后（重新）上线的服务才会打上这个标签，改动前
  // 部署的服务不会追溯补上，见后端 blade_os_client.upload_deployment 的说明。
  onlineProjectIds: string[]
}

const DEFAULT_ONLINE_SUMMARY: OnlineServicesSummary = {
  configured: false,
  online: 0,
  total: 0,
  onlineProjectIds: [],
}

const SERVICE_MANAGER_PATH = "/#open-app?id=service-manager"

// 项目列表页（统计栏、项目卡片小绿点）、侧边栏"项目"导航项都用同一份数据——
// react-query 按 queryKey 去重，几处各自 useQuery 也只会真正发一次请求。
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

/**
 * 服务表异步到位，入口地址必须跟着变；用同步快照会永久停在「未配置」，
 * 用户刷新前都看不到这个入口。
 */
export function useBladeOsServiceManagerUrl(): string | null {
  return usePlatformServiceUrl("os", SERVICE_MANAGER_PATH)
}

/** 命令式打开：点击时同步读一次最新快照。 */
export function bladeOsServiceManagerUrl(): string | null {
  return platformServiceUrl("os", SERVICE_MANAGER_PATH)
}

export function openBladeOsServiceManager(url = bladeOsServiceManagerUrl()): boolean {
  if (!url) return false
  window.open(url, "_blank", "noopener,noreferrer")
  return true
}

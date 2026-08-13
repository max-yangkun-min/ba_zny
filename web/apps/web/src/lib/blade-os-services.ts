import { apiFetchResponse } from "@/agent"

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

// blade-os 与软件工厂同机部署、共用宿主地址（桌面固定监听默认 80/443 端口），
// 不需要额外配置就能从当前页面地址推出桌面地址；blade-os 已支持
// `#open-app?id=<appId>` 深链（未登录会先过登录再回跳），直接拼给它。
export function openBladeOsServiceManager() {
  const osUrl = `${window.location.protocol}//${window.location.hostname}/#open-app?id=service-manager`
  window.open(osUrl, "_blank", "noopener,noreferrer")
}

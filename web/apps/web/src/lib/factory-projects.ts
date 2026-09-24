import { apiFetchResponse } from "@/agent"
import { AGENT_BOARD_API } from "@/components/agent-board/api/base"

/**
 * 软件工厂项目的列表数据层，软件工厂首页（AppDevPage）与导航「项目」页共用。
 * 解析、slug 推导这类判定逻辑只允许存在这一份；样式和排版各页自理。
 */
export interface FactoryProject {
  id: number
  name: string
  description: string
  workspace_path: string
  status: "running" | "pending" | "stopped"
  created_at: string
  updated_at: string
  is_favorite: boolean
  initialization_session_id?: string
  user_id?: string
  owner_username?: string | null
  owner_display_name?: string | null
}

function toText(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value)
}

export function toFactoryProject(raw: unknown): FactoryProject | null {
  if (!raw || typeof raw !== "object") return null
  const item = raw as Record<string, unknown>
  const id = Number(item.id)
  if (!Number.isFinite(id)) return null
  const status = toText(item.status)
  return {
    id,
    name: toText(item.name) || "未命名项目",
    description: toText(item.description),
    workspace_path: toText(item.workspace_path),
    status: status === "running" || status === "stopped" ? status : "pending",
    created_at: toText(item.created_at),
    updated_at: toText(item.updated_at),
    is_favorite: item.is_favorite === true || item.is_favorite === 1,
    initialization_session_id: toText(item.initialization_session_id) || undefined,
    user_id: toText(item.user_id) || undefined,
    owner_username: typeof item.owner_username === "string" ? item.owner_username : null,
    owner_display_name:
      typeof item.owner_display_name === "string" ? item.owner_display_name : null,
  }
}

export async function fetchFactoryProjects(): Promise<FactoryProject[]> {
  const resp = await apiFetchResponse(`${AGENT_BOARD_API}/projects`)
  if (!resp.ok) throw new Error("项目列表加载失败")
  const data: unknown = await resp.json()
  return Array.isArray(data)
    ? data.map(toFactoryProject).filter((item): item is FactoryProject => Boolean(item))
    : []
}

export function formatProjectTime(iso: string): string {
  const time = new Date(iso).getTime()
  if (!iso || Number.isNaN(time)) return ""
  const diff = Date.now() - time
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 1) return "刚刚"
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} 天前`
  return new Date(time).toLocaleDateString("zh-CN")
}

/** slug 不是后端字段，由工作区路径末段推导。 */
export function projectSlug(project: Pick<FactoryProject, "id" | "workspace_path">): string {
  const folder = project.workspace_path.split("/").filter(Boolean).at(-1)
  return folder || `project-${project.id}`
}

/** 搜索匹配用的文本。工厂首页与项目页共用，匹配范围只在这里改。 */
export function projectSearchText(
  project: Pick<FactoryProject, "id" | "name" | "description" | "workspace_path">,
): string {
  return `${project.name} ${project.description} ${projectSlug(project)}`.toLowerCase()
}

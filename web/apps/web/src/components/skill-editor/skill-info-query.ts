import { queryOptions, useQuery } from "@tanstack/react-query"
import { apiFetch } from "@/agent"
import { queryKeys } from "@/lib/query-keys"

export type SkillInfoResourceItem = {
  id?: string | number
  name?: string
  description?: string
  type?: string
  subtype?: string
  driver?: string
  base_url?: string
  kg_name?: string
  provider_type?: string
  config?: Record<string, unknown>
  tags?: string[] | string
  _filename?: string
  [key: string]: unknown
}

export type SkillInfoResourceCategory = "datasource" | "knowledge" | "tools" | "agent"

export interface SkillToolParameter {
  title?: string
  type: string
  description?: string
}

export interface SkillToolBySkill {
  name: string
  description: string
  parameters: {
    type: string
    properties: Record<string, SkillToolParameter>
    required?: string[]
  }
}

/** `GET /api/sessions/:id/skill-info`：技能编辑会话的元信息与 SKILL.md 里解析出的资源。 */
export interface SkillInfo {
  skill_id?: string | null
  display_name?: string | null
  description?: string | null
  editing_existing?: boolean
  skill_md?: string
  skill_test_session_id?: string | null
  resources?: Partial<Record<SkillInfoResourceCategory, SkillInfoResourceItem[]>> & {
    [key: string]: SkillInfoResourceItem[] | undefined
  }
  tools_by_skill?: SkillToolBySkill[]
}

/** 技能编辑器里所有读 skill-info 的地方都用这一份，保证同一个 key、同一种解析。 */
export function skillInfoQueryOptions(sessionId: string | null | undefined) {
  return queryOptions({
    queryKey: queryKeys.sessions.skillInfo(sessionId),
    queryFn: () =>
      apiFetch<SkillInfo | null>(`/api/sessions/${encodeURIComponent(sessionId ?? "")}/skill-info`),
    enabled: Boolean(sessionId),
  })
}

export function useSkillInfo(sessionId: string | null | undefined) {
  return useQuery(skillInfoQueryOptions(sessionId))
}

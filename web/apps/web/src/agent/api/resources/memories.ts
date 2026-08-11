import type { BladeClient } from "@blade-hq/agent-client"

export interface Memory {
  id: number
  type: "feedback" | "experience"
  content: string
  skill_name: string | null
  record_type: "memory" | "skill_comment" | null
  scope: string | null
  owner: string | null
  topic: string | null
  mem0_id: string | null
  superseded_by: number | null
  write_reason: string | null
  created_at: string
  updated_at: string | null
  hit_count: number
  last_hit_at: string | null
  disabled: boolean
  source_session: string
  /** 角色/技能记忆所有人都能看，但只有写入者能改内容/删除。 */
  editable?: boolean
  /** 编辑/删除之外，任何看得到这条记忆的人都能单独为自己启停（不影响别人）。 */
  can_toggle?: boolean
}

export interface MemoryListResponse {
  items: Memory[]
  total: number
}

export interface MemoryListParams {
  keyword?: string
  skill_name?: string
  type?: string
  record_type?: string
  scope?: string
  owner?: string
  topic?: string
  status?: string
  offset?: number
  limit?: number
}

export interface MemoryCreateBody {
  content: string
  type?: "feedback" | "experience"
  skill_name?: string | null
  record_type?: "memory" | "skill_comment" | null
  scope?: string | null
  owner?: string | null
  topic?: string | null
  mem0_id?: string | null
  write_reason?: string | null
}

export class MemoriesResource {
  constructor(private client: BladeClient) {}

  createMemory(body: MemoryCreateBody): Promise<Memory> {
    return this.client.json("POST", "/api/memories", body)
  }

  listMemories(params?: MemoryListParams): Promise<MemoryListResponse> {
    const search = new URLSearchParams()
    if (params?.keyword) search.set("keyword", params.keyword)
    if (params?.skill_name != null) search.set("skill_name", params.skill_name)
    if (params?.type) search.set("type", params.type)
    if (params?.record_type) search.set("record_type", params.record_type)
    if (params?.scope) search.set("scope", params.scope)
    if (params?.owner) search.set("owner", params.owner)
    if (params?.topic) search.set("topic", params.topic)
    if (params?.status) search.set("status", params.status)
    if (params?.offset !== undefined) search.set("offset", String(params.offset))
    if (params?.limit !== undefined) search.set("limit", String(params.limit))
    const qs = search.toString()
    return this.client.json("GET", `/api/memories${qs ? `?${qs}` : ""}`)
  }

  getMemory(id: number): Promise<Memory> {
    return this.client.json("GET", `/api/memories/${id}`)
  }

  updateMemory(id: number, body: Partial<MemoryCreateBody>): Promise<Memory> {
    return this.client.json("PUT", `/api/memories/${id}`, body)
  }

  patchMemory(id: number, disabled: boolean): Promise<Memory> {
    return this.client.json("PATCH", `/api/memories/${id}`, { disabled })
  }

  deleteMemory(id: number): Promise<{ ok: boolean }> {
    return this.client.json("DELETE", `/api/memories/${id}`)
  }

  batchMemories(
    action: "delete" | "disable" | "enable",
    ids: number[],
  ): Promise<{ ok: boolean; count: number }> {
    return this.client.json("POST", "/api/memories/batch", { action, ids })
  }
}

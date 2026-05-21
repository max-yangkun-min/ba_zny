import { apiFetch } from "./client"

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

export async function createMemory(body: MemoryCreateBody): Promise<Memory> {
  return apiFetch("/api/memories", {
    method: "POST",
    body: JSON.stringify(body),
  })
}

export async function listMemories(params?: MemoryListParams): Promise<MemoryListResponse> {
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
  return apiFetch(`/api/memories${qs ? `?${qs}` : ""}`)
}

export async function getMemory(id: number): Promise<Memory> {
  return apiFetch(`/api/memories/${id}`)
}

export async function updateMemory(
  id: number,
  body: {
    content?: string
    type?: "feedback" | "experience"
    skill_name?: string | null
    record_type?: "memory" | "skill_comment" | null
    scope?: string | null
    owner?: string | null
    topic?: string | null
    mem0_id?: string | null
    write_reason?: string | null
  },
): Promise<Memory> {
  return apiFetch(`/api/memories/${id}`, {
    method: "PUT",
    body: JSON.stringify(body),
  })
}

export async function patchMemory(id: number, disabled: boolean): Promise<Memory> {
  return apiFetch(`/api/memories/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ disabled }),
  })
}

export async function deleteMemory(id: number): Promise<{ ok: boolean }> {
  return apiFetch(`/api/memories/${id}`, { method: "DELETE" })
}

export async function batchMemories(
  action: "delete" | "disable" | "enable",
  ids: number[],
): Promise<{ ok: boolean; count: number }> {
  return apiFetch("/api/memories/batch", {
    method: "POST",
    body: JSON.stringify({ action, ids }),
  })
}

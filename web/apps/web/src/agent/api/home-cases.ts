import type { CaseDemoEvent } from "@blade-hq/agent-react"
import { apiFetch } from "./client"

export interface HomeCase {
  id: string
  name: string
  description: string
  prompt: string
  file_count: number
  has_process: boolean
  skills: string[]
  files: { name: string }[]
  cover_url: string | null
}

export interface CaseSnapshot extends HomeCase {
  events: CaseDemoEvent[]
}

export interface CaseSource {
  prompt: string
  skills: string[]
  files: { name: string; path: string; deliverable: boolean }[]
  files_unavailable?: boolean
}

export const caseLibraryKey = ["admin", "case-library"] as const
export const homeCasesKey = ["home-cases"] as const
export const caseDetailKey = (id: string | null) => ["case", id] as const
export const skillCasesKey = ["skill-cases"] as const

export function readHomeCases(ids: string[], signal?: AbortSignal) {
  if (!ids.length) return Promise.resolve([])
  const query = new URLSearchParams()
  for (const id of ids) query.append("ids", id)
  return apiFetch<HomeCase[]>(`/api/home/cases?${query}`, { signal })
}

export const readCase = (id: string, signal?: AbortSignal) =>
  apiFetch<CaseSnapshot>(`/api/home/cases/${encodeURIComponent(id)}`, { signal })

export const readSkillCases = (skill: string, signal?: AbortSignal) =>
  apiFetch<HomeCase[]>(`/api/skill-cases?${new URLSearchParams({ skill })}`, { signal })

export const readCaseLibrary = (signal?: AbortSignal) =>
  apiFetch<{ cases: HomeCase[] }>("/api/admin/cases", { signal })

export const readCaseSource = (sessionId: string, signal?: AbortSignal) =>
  apiFetch<CaseSource>(`/api/admin/home/cases/sessions/${encodeURIComponent(sessionId)}`, { signal })

export const caseWrite = <T>(path: string, method: string, body?: unknown) =>
  apiFetch<T>(`/api/admin/cases${path}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
  })

export function uploadCaseCover(id: string, file: File) {
  const body = new FormData()
  body.append("file", file)
  return apiFetch<HomeCase>(`/api/admin/cases/${encodeURIComponent(id)}/cover`, { method: "PUT", body })
}

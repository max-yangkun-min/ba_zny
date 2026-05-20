import type { Solution } from "../types/solution"
import { apiFetch, apiFetchText } from "./client"

export async function fetchSolutions(): Promise<Solution[]> {
  const payload = await apiFetch<Solution[] | { items?: Solution[] }>("/api/solutions")
  if (Array.isArray(payload)) {
    return payload
  }
  return Array.isArray(payload.items) ? payload.items : []
}

export async function fetchSolutionFile(solutionId: string, filePath: string): Promise<string> {
  return apiFetchText(
    `/api/solutions/${encodeURIComponent(solutionId)}/files/${encodeURIComponent(filePath)}`,
  )
}

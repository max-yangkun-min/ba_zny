import { apiFetch } from "./client"

export async function getUserPreference(key: string): Promise<string | null> {
  const response = await apiFetch<{ value: string | null }>(
    `/api/user/preferences/${encodeURIComponent(key)}`,
  )
  return response.value
}

export async function setUserPreference(key: string, value: string): Promise<void> {
  await apiFetch<{ value: string }>(`/api/user/preferences/${encodeURIComponent(key)}`, {
    method: "PUT",
    body: JSON.stringify({ value }),
  })
}

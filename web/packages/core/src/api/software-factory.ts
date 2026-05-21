import { apiFetch, getAuthedUrl, getBaseUrl } from "./client"
import { useAuthStore } from "../stores/auth-store"

export interface SoftwareFactoryTopicModule {
  software_id: number
  topic_key: string
  topic_title: string
  topic_description: string
  module_key: string
  module_name: string
  required: boolean
  enabled: boolean
  order_index: number
  session_id: string | null
  sub_key: string
  label: string
  opt: string
  assignee_name: string | null
  assignee_type: string | null
  timeline_json: string
  created_at: string
  updated_at: string
}

export interface SoftwareFactoryModuleBlueprint {
  key: string
  name: string
  required: boolean
  order_index: number
}

export interface SoftwareFactorySoftware {
  id: number
  name: string
  description: string
  issue_session_id: string | null
  created_at: string
  updated_at: string
  module_blueprints: SoftwareFactoryModuleBlueprint[]
  topic_modules: SoftwareFactoryTopicModule[]
}

export interface CreateSoftwareFactorySoftwarePayload {
  name: string
  description?: string
}

export interface SoftwareFactorySharedFile {
  id: number
  software_id: number
  module_key: string
  module_name: string
  session_id: string
  file_path: string
  file_name: string
  created_at: string
  updated_at: string
}

export interface CreateSoftwareFactorySharedFilePayload {
  module_key: string
  session_id: string
  file_path: string
  file_name?: string
}

export interface SoftwareFactoryTopic {
  id: number
  software_id: number
  topic_key: string
  title: string
  description: string
  order_index: number
  created_at: string
  updated_at: string
}

export async function listSoftware(): Promise<SoftwareFactorySoftware[]> {
  return apiFetch("/api/software-factory/software")
}

export async function getSoftware(softwareId: number): Promise<SoftwareFactorySoftware> {
  return apiFetch(`/api/software-factory/software/${softwareId}`)
}

export async function deleteSoftware(softwareId: number): Promise<{ ok: boolean }> {
  return apiFetch(`/api/software-factory/software/${softwareId}`, {
    method: "DELETE",
  })
}

export async function createSoftware(
  payload: CreateSoftwareFactorySoftwarePayload,
): Promise<SoftwareFactorySoftware> {
  return apiFetch("/api/software-factory/software", {
    method: "POST",
    body: JSON.stringify(payload),
  })
}

export async function updateSoftware(
  softwareId: number,
  payload: { name?: string; description?: string },
): Promise<SoftwareFactorySoftware> {
  return apiFetch(`/api/software-factory/software/${softwareId}`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  })
}

export async function bindTopicModuleSession(
  softwareId: number,
  topicKey: string,
  moduleKey: string,
  sessionId: string,
  assignee?: { name?: string | null; type?: string | null },
): Promise<SoftwareFactorySoftware> {
  return apiFetch(`/api/software-factory/software/${softwareId}/topics/${topicKey}/modules/${moduleKey}/session`, {
    method: "PATCH",
    body: JSON.stringify({
      session_id: sessionId,
      assignee_name: assignee?.name ?? null,
      assignee_type: assignee?.type ?? null,
    }),
  })
}

export async function submitModuleForReview(
  softwareId: number,
  topicKey: string,
  moduleKey: string,
  subKey = "default",
): Promise<SoftwareFactoryTopicModule> {
  return apiFetch(
    `/api/software-factory/software/${softwareId}/topics/${topicKey}/modules/${moduleKey}/submit-review`,
    { method: "POST", body: JSON.stringify({ sub_key: subKey }) },
  )
}

export async function completeModule(
  softwareId: number,
  topicKey: string,
  moduleKey: string,
  subKey = "default",
): Promise<SoftwareFactoryTopicModule> {
  return apiFetch(
    `/api/software-factory/software/${softwareId}/topics/${topicKey}/modules/${moduleKey}/complete`,
    { method: "POST", body: JSON.stringify({ sub_key: subKey }) },
  )
}

export async function reopenModule(
  softwareId: number,
  topicKey: string,
  moduleKey: string,
  subKey = "default",
): Promise<SoftwareFactoryTopicModule> {
  return apiFetch(
    `/api/software-factory/software/${softwareId}/topics/${topicKey}/modules/${moduleKey}/reopen`,
    { method: "POST", body: JSON.stringify({ sub_key: subKey }) },
  )
}

export async function listSharedFiles(softwareId: number): Promise<SoftwareFactorySharedFile[]> {
  return apiFetch(`/api/software-factory/software/${softwareId}/shared-files`)
}

export async function createSharedFile(
  softwareId: number,
  payload: CreateSoftwareFactorySharedFilePayload,
): Promise<SoftwareFactorySharedFile> {
  return apiFetch(`/api/software-factory/software/${softwareId}/shared-files`, {
    method: "POST",
    body: JSON.stringify(payload),
  })
}

export async function uploadSoftwareDocuments(
  softwareId: number,
  files: File[],
): Promise<{ uploaded: string[]; failed: string[] }> {
  const formData = new FormData()
  for (const file of files) {
    formData.append("files", file)
  }
  const token = useAuthStore.getState().token
  const headers: Record<string, string> = {}
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  const res = await fetch(`${getBaseUrl()}/api/software-factory/software/${softwareId}/upload-documents`, {
    method: "POST",
    credentials: "include",
    headers,
    body: formData,
  })
  if (!res.ok) {
    const body = await res.text()
    throw new Error(`API ${res.status}: ${body}`)
  }
  return res.json()
}

export async function ensureIssueSession(softwareId: number): Promise<{ session_id: string }> {
  return apiFetch(`/api/software-factory/software/${softwareId}/issue-session`, {
    method: "POST",
  })
}

export interface CodingTask {
  name: string
  path: string
  files: string[]
}

export interface CodingTaskTopic {
  topic_name: string
  tasks: CodingTask[]
}

export async function listCodingTasks(softwareId: number): Promise<{ topics: CodingTaskTopic[] }> {
  return apiFetch(`/api/software-factory/software/${softwareId}/coding-tasks`)
}

export async function startCoding(
  softwareId: number,
  payload: {
    topic_name: string
    task_paths: string[]
    assignee_name?: string | null
    assignee_type?: string | null
  },
): Promise<{ session_id: string; topic_name: string; task_names: string[] }> {
  return apiFetch(`/api/software-factory/software/${softwareId}/start-coding`, {
    method: "POST",
    body: JSON.stringify(payload),
  })
}

export async function readShareFileContent(
  softwareId: number,
  path: string,
): Promise<{ content: string }> {
  return apiFetch(
    `/api/software-factory/software/${softwareId}/share-file-content?path=${encodeURIComponent(path)}`,
  )
}

export async function syncShare(softwareId: number): Promise<{ synced_sessions: string[] }> {
  return apiFetch(`/api/software-factory/software/${softwareId}/sync-share`, {
    method: "POST",
  })
}

export async function listTopics(softwareId: number): Promise<SoftwareFactoryTopic[]> {
  return apiFetch(`/api/software-factory/software/${softwareId}/topics`)
}

export async function replaceTopics(
  softwareId: number,
  topics: Array<{ topic_key: string; title: string; description?: string }>,
): Promise<SoftwareFactoryTopic[]> {
  return apiFetch(`/api/software-factory/software/${softwareId}/topics`, {
    method: "PUT",
    body: JSON.stringify({ topics }),
  })
}

export function getFactoryExportUrl(softwareId: number): string {
  return getAuthedUrl(`/api/software-factory/software/${softwareId}/export`)
}

export async function importFactory(
  file: File,
): Promise<{ software_id: number; session_id_map: Record<string, string> }> {
  const formData = new FormData()
  formData.append("file", file)
  const token = useAuthStore.getState().token
  const headers: Record<string, string> = {}
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }
  const res = await fetch(`${getBaseUrl()}/api/software-factory/software/import`, {
    method: "POST",
    credentials: "include",
    headers,
    body: formData,
  })
  if (!res.ok) {
    const body = await res.text()
    throw new Error(`API ${res.status}: ${body}`)
  }
  return res.json()
}

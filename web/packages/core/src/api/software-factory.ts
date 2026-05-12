import { apiFetch } from "./client"

export interface SoftwareFactoryModule {
  module_key: string
  module_name: string
  required: boolean
  enabled: boolean
  order_index: number
  session_id: string | null
  started_at: string | null
  first_output_at: string | null
}

export interface SoftwareFactorySoftware {
  id: number
  name: string
  description: string
  created_at: string
  updated_at: string
  modules: SoftwareFactoryModule[]
}

export interface CreateSoftwareFactorySoftwarePayload {
  name: string
  description?: string
  enable_ui_design: boolean
  enable_technical_design: boolean
  enable_work_split: boolean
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

export async function listSoftware(): Promise<SoftwareFactorySoftware[]> {
  return apiFetch("/api/software-factory/software")
}

export async function getSoftware(softwareId: number): Promise<SoftwareFactorySoftware> {
  return apiFetch(`/api/software-factory/software/${softwareId}`)
}

export async function createSoftware(
  payload: CreateSoftwareFactorySoftwarePayload,
): Promise<SoftwareFactorySoftware> {
  return apiFetch("/api/software-factory/software", {
    method: "POST",
    body: JSON.stringify(payload),
  })
}

export async function bindModuleSession(
  softwareId: number,
  moduleKey: string,
  sessionId: string,
): Promise<SoftwareFactorySoftware> {
  return apiFetch(`/api/software-factory/software/${softwareId}/modules/${moduleKey}/session`, {
    method: "PATCH",
    body: JSON.stringify({ session_id: sessionId }),
  })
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

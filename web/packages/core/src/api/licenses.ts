import { apiFetch, getBaseUrl } from "./client"
import { useAuthStore } from "../stores/auth-store"

interface DeviceUuidResponse {
  device_uuid: string
}

interface LicenseValidateResponse {
  version?: string
  expired?: number
  validate: boolean
  remaining_days?: number
  remaining_hours?: number
  message?: string
  device_uuid?: string
}

interface LicenseStatusResponse {
  enabled: boolean
}

interface UploadLicenseResponse {
  success: boolean
  message: string
  remaining_days?: number
}

export async function getDeviceUuid(): Promise<DeviceUuidResponse> {
  return apiFetch("/api/licenses/device-uuid")
}

export async function validateLicense(): Promise<LicenseValidateResponse> {
  return apiFetch("/api/licenses/validate")
}

export async function getLicenseStatus(): Promise<LicenseStatusResponse> {
  return apiFetch("/api/licenses/status")
}

export async function uploadLicense(file: File): Promise<UploadLicenseResponse> {
  const formData = new FormData()
  formData.append("file", file)

  const token = useAuthStore.getState().token
  const headers: Record<string, string> = {}
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }

  const response = await fetch(`${getBaseUrl()}/api/licenses/upload`, {
    method: "POST",
    credentials: "include",
    headers,
    body: formData,
  })

  if (!response.ok) {
    const errorText = await response.text()
    let detail: string | undefined
    try {
      const errorData = JSON.parse(errorText)
      detail = errorData.detail
    } catch {
      // Not JSON
    }
    throw new Error(detail || errorText)
  }

  return response.json()
}

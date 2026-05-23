import type { BladeClient } from "../blade-client"

export interface DeviceUuidResponse {
  device_uuid: string
}

export interface LicenseValidateResponse {
  version?: string
  expired?: number
  validate: boolean
  remaining_days?: number
  remaining_hours?: number
  message?: string
  device_uuid?: string
}

export interface LicenseStatusResponse {
  enabled: boolean
}

export interface UploadLicenseResponse {
  success: boolean
  message: string
  remaining_days?: number
}

export class LicensesResource {
  constructor(private client: BladeClient) {}

  getDeviceUuid(): Promise<DeviceUuidResponse> {
    return this.client.json("GET", "/api/licenses/device-uuid")
  }

  validateLicense(): Promise<LicenseValidateResponse> {
    return this.client.json("GET", "/api/licenses/validate")
  }

  getLicenseStatus(): Promise<LicenseStatusResponse> {
    return this.client.json("GET", "/api/licenses/status")
  }

  async uploadLicense(file: File): Promise<UploadLicenseResponse> {
    const formData = new FormData()
    formData.append("file", file)
    const response = await this.client.formData("POST", "/api/licenses/upload", formData)
    return response.json() as Promise<UploadLicenseResponse>
  }
}

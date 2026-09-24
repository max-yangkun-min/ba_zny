import type { BladeClient } from "@blade-hq/agent-client"

export type ComputerUpgradeReason =
  | "no_container"
  | "no_target"
  | "current_latest"
  | "up_to_date"
  | "upgrade_available"

export interface ComputerUpgradeStatusResponse {
  upgrade_available: boolean
  reason: ComputerUpgradeReason
  current_version: string | null
  target_version: string | null
}

export interface UpgradeComputerResponse {
  target_version: string | null
  previous_version: string | null
  removed_containers: number
  removed_volume: boolean
  cleared_memo: number
}

export interface RestartSandboxResponse {
  removed_containers: number
  cleared_memo: number
}

export class UserPreferencesResource {
  constructor(private client: BladeClient) {}

  async getUserPreference(key: string): Promise<string | null> {
    const response = await this.client.json<{ value: string | null }>(
      "GET",
      `/api/user/preferences/${encodeURIComponent(key)}`,
    )
    return response.value
  }

  /** 一次读多个偏好；每个请求的 key 都在结果里，没存过的为 null。值原样返回。 */
  async getUserPreferences(keys: readonly string[]): Promise<Record<string, string | null>> {
    const query = new URLSearchParams()
    for (const key of keys) query.append("key", key)
    const response = await this.client.json<{ values: Record<string, string | null> }>(
      "GET",
      `/api/user/preferences?${query.toString()}`,
    )
    return response.values
  }

  async setUserPreference(key: string, value: string): Promise<void> {
    await this.client.json<{ value: string }>(
      "PUT",
      `/api/user/preferences/${encodeURIComponent(key)}`,
      { value },
    )
  }

  async setPersistentDefault(value: boolean): Promise<void> {
    await this.client.json<{ value: string }>(
      "PUT",
      "/api/users/me/preferences/sandbox.persistent_default",
      { value: value ? "true" : "false" },
    )
  }

  async resetComputer(): Promise<void> {
    await this.client.json("POST", "/api/users/me/reset-computer", {})
  }

  async restartSandbox(): Promise<RestartSandboxResponse> {
    return await this.client.json<RestartSandboxResponse>(
      "POST",
      "/api/users/me/restart-sandbox",
      {},
    )
  }

  async getComputerUpgradeStatus(): Promise<ComputerUpgradeStatusResponse> {
    return await this.client.json<ComputerUpgradeStatusResponse>(
      "GET",
      "/api/users/me/computer-upgrade",
    )
  }

  async upgradeComputer(): Promise<UpgradeComputerResponse> {
    return await this.client.json<UpgradeComputerResponse>(
      "POST",
      "/api/users/me/upgrade-computer",
      {},
    )
  }
}

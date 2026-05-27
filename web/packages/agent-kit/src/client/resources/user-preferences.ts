import type { BladeClient } from "../blade-client"

export class UserPreferencesResource {
  constructor(private client: BladeClient) {}

  async getUserPreference(key: string): Promise<string | null> {
    const response = await this.client.json<{ value: string | null }>(
      "GET",
      `/api/user/preferences/${encodeURIComponent(key)}`,
    )
    return response.value
  }

  async setUserPreference(key: string, value: string): Promise<void> {
    await this.client.json<{ value: string }>(
      "PUT",
      `/api/user/preferences/${encodeURIComponent(key)}`,
      { value },
    )
  }

  async getPersistentDefault(): Promise<boolean> {
    const response = await this.client.json<{ value: string | null }>(
      "GET",
      "/api/users/me/preferences/sandbox.persistent_default",
    )
    return response.value === "true"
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
}

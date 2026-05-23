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
}

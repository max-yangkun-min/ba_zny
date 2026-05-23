import type { BladeClient } from "../blade-client"

export interface UserInfo {
  id: string
  username: string
  display_name?: string | null
  avatar_url: string | null
  token: string
  auth_type: "casdoor"
  is_admin?: boolean
}

export interface ProvidersResponse {
  providers: Array<{
    name: string
    authorize_url: string
  }>
  password_enabled: boolean
}

export class AuthResource {
  constructor(private client: BladeClient) {}

  getProviders(): Promise<ProvidersResponse> {
    return this.client.json("GET", "/api/auth/providers")
  }

  getMe(): Promise<UserInfo> {
    return this.client.json("GET", "/api/auth/me")
  }

  logout(): Promise<{ logout_url: string }> {
    return this.client.json("POST", "/api/auth/logout")
  }
}

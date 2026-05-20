import { apiFetch } from "./client"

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

export async function getProviders(): Promise<ProvidersResponse> {
  return apiFetch("/api/auth/providers")
}

export async function getMe(): Promise<UserInfo> {
  return apiFetch("/api/auth/me")
}

export async function logout(): Promise<{ logout_url: string }> {
  return apiFetch("/api/auth/logout", {
    method: "POST",
  })
}

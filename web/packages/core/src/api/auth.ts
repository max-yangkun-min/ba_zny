import { apiFetch } from "./client"

export interface AuthResponse {
  token: string
  user: { id: string; username: string; avatar_url: string | null }
}

export interface UserInfo {
  id: string
  username: string
  avatar_url: string | null
  token: string
  auth_type: "local" | "casdoor"
}

export interface ProvidersResponse {
  providers: string[]
  password_enabled: boolean
  authorize_base_url: string
}

export async function register(username: string, password: string): Promise<AuthResponse> {
  return apiFetch("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  })
}

export async function login(username: string, password: string): Promise<AuthResponse> {
  return apiFetch("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ username, password }),
  })
}

export async function getProviders(): Promise<ProvidersResponse> {
  return apiFetch("/api/auth/oauth/providers")
}

export async function getMe(): Promise<UserInfo> {
  return apiFetch("/api/auth/me")
}

export async function logout(): Promise<{ ok: boolean }> {
  return apiFetch("/api/auth/logout", {
    method: "POST",
  })
}

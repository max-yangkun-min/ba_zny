import { apiFetch } from "./client"

interface AuthResponse {
  token: string
  user: { id: string; username: string }
}

interface UserInfo {
  id: string
  username: string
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

export async function getMe(): Promise<UserInfo> {
  return apiFetch("/api/auth/me")
}

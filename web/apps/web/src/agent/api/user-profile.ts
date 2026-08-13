import { apiFetch } from "./client"

export interface UserProfile {
  work_identity: string[]
  primary_goal: string[]
  coding_experience: string | null
  result_preference: string | null
  response_effort: number
  onboarding_handled: boolean
  updated_at: string | null
}

export type SaveUserProfile = Partial<
  Pick<
    UserProfile,
    | "work_identity"
    | "primary_goal"
    | "coding_experience"
    | "result_preference"
    | "response_effort"
  >
>

const PROFILE_PATH = "/api/users/me/profile"

export function getUserProfile(): Promise<UserProfile> {
  return apiFetch<UserProfile>(PROFILE_PATH)
}

export function saveUserProfile(profile: SaveUserProfile): Promise<UserProfile> {
  return apiFetch<UserProfile>(PROFILE_PATH, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(profile),
  })
}

export function skipUserProfile(): Promise<UserProfile> {
  return apiFetch<UserProfile>(`${PROFILE_PATH}/skip`, { method: "POST" })
}

export function clearUserProfile(): Promise<UserProfile> {
  return apiFetch<UserProfile>(`${PROFILE_PATH}/clear`, { method: "POST" })
}

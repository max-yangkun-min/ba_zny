export function userProfileQueryKey(userId: string) {
  return ["user-profile", userId] as const
}

export function profileActionError(fallback: string): string {
  return `${fallback}，请检查网络后重试。`
}

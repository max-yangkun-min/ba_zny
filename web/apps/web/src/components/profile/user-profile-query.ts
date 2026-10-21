import { userProfileApi } from "@/agent"
import { queryKeys } from "@/lib/query-keys"

export function userProfileQueryKey(userId: string) {
  return queryKeys.settings.userProfile(userId)
}

/**
 * 资料 query 的唯一定义。启动预取和 `UserProfileGate` 必须完全一致
 * （queryKey / queryFn / staleTime），否则预取只是在旁边多发一次请求，
 * 用户还是得等第二轮。
 */
export function userProfileQueryOptions(userId: string) {
  return {
    queryKey: userProfileQueryKey(userId),
    queryFn: userProfileApi.getUserProfile,
    staleTime: 30_000,
  }
}

export function profileActionError(fallback: string, error?: unknown): string {
  if ((error as { status?: number })?.status === 422) return "答案与当前问卷不一致，请检查后重试。"
  if ((error as { status?: number })?.status === 409) return "问卷已更新，请刷新页面后重新填写；之前保存的资料仍然保留。"
  return `${fallback}，请检查网络后重试。`
}

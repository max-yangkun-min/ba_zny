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

export function profileActionError(fallback: string): string {
  return `${fallback}，请检查网络后重试。`
}

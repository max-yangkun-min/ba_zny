import { useAuthStore, useRuntimeFeaturesStore, userPreferencesApi } from "@/agent"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useCallback } from "react"

/** 每个用户自己的"不再显示"记录，值是当时那条通知的 notice_id。 */
export const SITE_NOTICE_DISMISSED_KEY = "ui.site_notice_dismissed"

export function siteNoticeDismissedQueryKey(userId: string | null | undefined) {
  return ["site-notice-dismissed", userId ?? "anonymous"] as const
}

export interface SiteNoticeView {
  title: string
  body: string
  /** 点"不再显示"时调用；记录的是当前通知的标识。 */
  dismiss: () => void
}

/**
 * 首页顶部要展示的通知，不可展示时返回 null。
 *
 * 两个来源决定它：管理员配置的内容来自启动时读到的 /api/config，用户自己的
 * "不再显示"来自用户偏好。所以管理员改了内容（通知标识随之变化），之前关过
 * 通知的用户会再看一次。
 */
export function useSiteNotice(): SiteNoticeView | null {
  const queryClient = useQueryClient()
  const notice = useRuntimeFeaturesStore((state) => state.siteNotice)
  const userId = useAuthStore((state) => state.user?.id ?? null)
  const showable = notice.enabled && Boolean(notice.title || notice.body)
  const queryKey = siteNoticeDismissedQueryKey(userId)
  const dismissed = useQuery({
    queryKey,
    queryFn: async () =>
      (await userPreferencesApi.getUserPreference(SITE_NOTICE_DISMISSED_KEY)) ?? "",
    enabled: Boolean(userId) && showable,
    staleTime: 60_000,
  })

  const dismiss = useCallback(() => {
    if (!userId || !notice.notice_id) return
    // 先让这一帧不再渲染：通知"关不掉"比"写失败后下次启动又出现"更让人困扰，
    // 所以写入失败不重试也不提示。
    queryClient.setQueryData(queryKey, notice.notice_id)
    void userPreferencesApi
      .setUserPreference(SITE_NOTICE_DISMISSED_KEY, notice.notice_id)
      .catch(() => undefined)
  }, [notice.notice_id, queryClient, queryKey, userId])

  if (!showable || !userId) return null
  // 读偏好期间先不展示：否则关过这条通知的用户每次打开首页都会先闪一下。
  // 读失败时照常展示——通知"该看到却没看到"比"多看到一次"更难被发现。
  if (dismissed.isPending) return null
  if (dismissed.data === notice.notice_id) return null
  return { title: notice.title, body: notice.body, dismiss }
}

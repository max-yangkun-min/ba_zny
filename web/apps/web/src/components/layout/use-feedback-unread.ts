import { apiFetch } from "@/agent/api/client"
import { feedbackKeys } from "@/lib/feedback-keys"
import { useQuery } from "@tanstack/react-query"

/**
 * 侧栏要显示的未读回复数。
 *
 * 单独放一个小模块，是因为侧栏属于启动即加载的应用外壳：如果它从
 * `pages/FeedbackPage` 里 import 这个 hook，整页模块（连同页面里的图片预览、
 * 表单等）就会被重新拉进首屏依赖图，路由那边的按需加载也就白做了。
 */
export function useFeedbackUnread(poll = true): number {
  const query = useQuery({
    queryKey: feedbackKeys.badge,
    queryFn: () => apiFetch<{ unread: number }>("/api/feedback"),
    enabled: poll,
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
  })
  return query.data?.unread ?? 0
}

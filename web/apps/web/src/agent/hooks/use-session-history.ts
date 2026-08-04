import { useIsFetching } from "@tanstack/react-query"
import { sessionHistoryQueryKey, useSessionStore } from "../stores/session-store"

/**
 * 会话历史是否正在加载。大会话的历史要几秒才回来，这段时间消息区还是空的，
 * 界面需要给出反馈而不是显示"空对话"。
 *
 * 刚创建的会话不算加载中：它本来就没有历史，显示骨架只会白闪一下。
 */
export function useIsSessionHistoryLoading(sessionId: string): boolean {
  const isFetching = useIsFetching({ queryKey: sessionHistoryQueryKey(sessionId) }) > 0
  const isFresh = useSessionStore((state) => state.isFreshSession(sessionId))
  return isFetching && !isFresh
}

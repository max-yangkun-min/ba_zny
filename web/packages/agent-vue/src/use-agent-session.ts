import type { AgentSession, SessionState } from "@blade-hq/agent-client"
import { type MaybeRefOrGetter, onScopeDispose, type ShallowRef, shallowRef, toValue, watch } from "vue"

/**
 * 订阅一个会话的状态快照：状态一变就换新对象，所以用 `shallowRef` 即可驱动 Vue 更新。
 *
 * 入参可以是会话本身、ref 或 getter——会话换了自动换订阅，所在作用域销毁时自动取消订阅。
 * 会话还没就绪（null）时返回值也是 null。
 */
export function useAgentSession(
  session: MaybeRefOrGetter<AgentSession | null | undefined>,
): ShallowRef<SessionState | null> {
  const state = shallowRef<SessionState | null>(null)
  let unsubscribe: (() => void) | null = null

  const stop = watch(
    () => toValue(session),
    (current) => {
      unsubscribe?.()
      unsubscribe = null
      if (!current) {
        state.value = null
        return
      }
      state.value = current.getState()
      unsubscribe = current.subscribe(() => {
        state.value = current.getState()
      })
    },
    { immediate: true },
  )

  onScopeDispose(() => {
    stop()
    unsubscribe?.()
    unsubscribe = null
  })

  return state
}

/**
 * 后台任务在本机的隐藏记录。实现只有一份，在 agent-react 富输入的 `backgroundTaskDismissals`
 * （后台任务入口从那里读）；这里保留内置 Web 原来的 store 用法（方案布局经 `kit.useBackgroundStore`
 * 读），不再自己存状态。任务数据本身由 React Query 持有（hooks/use-background-tasks）。
 */
import { backgroundTaskDismissals } from "@blade-hq/agent-react/internal"
import { useSyncExternalStore } from "react"

interface BackgroundState {
  dismissedTaskIds: Record<string, string[]>
  dismissTask: (sessionId: string, taskId: string) => void
  // bootstrap 给每个 store 接 client；隐藏记录不需要
  setClient: () => void
}

const actions = {
  dismissTask: backgroundTaskDismissals.dismiss,
  setClient: () => {},
}

function getState(): BackgroundState {
  return { dismissedTaskIds: backgroundTaskDismissals.getState(), ...actions }
}

function useBackgroundStoreHook<T>(selector: (state: BackgroundState) => T): T {
  const dismissed = useSyncExternalStore(
    backgroundTaskDismissals.subscribe,
    backgroundTaskDismissals.getState,
    backgroundTaskDismissals.getState,
  )
  return selector({ dismissedTaskIds: dismissed, ...actions })
}

export const useBackgroundStore = Object.assign(useBackgroundStoreHook, {
  getState,
  subscribe: backgroundTaskDismissals.subscribe,
})

import { backgroundTaskDismissals } from "@blade-hq/agent-react/internal"
import { useSyncExternalStore } from "react"

interface BackgroundState {
  dismissedTaskIds: Record<string, string[]>
  dismissTask: (sessionId: string, taskId: string) => void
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

import type { BladeClient } from "@blade-hq/agent-client"
import { resetInputHistoryStorage } from "./input-history-storage"

const resetters = new WeakMap<BladeClient, Set<() => void>>()

export function onInputCachesReset(client: BladeClient, reset: () => void): () => void {
  let set = resetters.get(client)
  if (!set) {
    set = new Set()
    resetters.set(client, set)
  }
  set.add(reset)
  return () => { set.delete(reset) }
}

export function resetInputCaches(client: BladeClient): void {
  resetInputHistoryStorage()
  for (const reset of resetters.get(client) ?? []) reset()
}

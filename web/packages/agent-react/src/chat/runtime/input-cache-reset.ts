/**
 * 换身份（登出、换账号、换后端）时清掉富输入按 client 缓存的数据（技能菜单、模型目录等），
 * 新身份不会看到上一个身份的清单。富输入的缓存在这里登记清理函数；宿主在身份变化时调用
 * `resetInputCaches`。放在 internal 入口，宿主调用它不必引入富输入。
 */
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

import type { BladeClient } from "@blade-hq/agent-client"
import { onInputCachesReset } from "../../chat/runtime/input-cache-reset"

export interface UserHomeEntry {
  name: string
  path: string
  is_dir: boolean
}

/** Cache directory listings during one completion interaction. */
const CACHE_TTL_MS = 15_000

/** 按 client 分开（不同后端、不同身份互不串），换身份时经 `resetInputCaches` 清空。 */
interface HomeCaches {
  dirs: Map<string, { at: number; entries: Promise<UserHomeEntry[]> }>
}
const cachesByClient = new WeakMap<BladeClient, HomeCaches>()

function cachesFor(client: BladeClient): HomeCaches {
  const existing = cachesByClient.get(client)
  if (existing) return existing
  const caches: HomeCaches = { dirs: new Map() }
  cachesByClient.set(client, caches)
  onInputCachesReset(client, () => {
    if (cachesByClient.get(client) === caches) cachesByClient.delete(client)
  })
  return caches
}

/**
 * 列出用户云电脑 HOME 下某个目录的内容。不需要会话——首页在还没建会话时
 * 就要能引用这些文件。后端已按统一规则跳过隐藏项、依赖目录和编译产物。
 *
 * 补全菜单每敲一个字符都会问一次候选，而在同一个目录里继续输入时问的是同
 * 一个目录——后端返回整个目录、过滤在前端做，几千个文件的目录每次就是几百
 * KB。所以按目录缓存一小段时间：缓存的是 Promise，连续输入产生的并发请求
 * 也会自动合并成一个。失败不留缓存，下次重试。
 */
export function listUserHomeDir(client: BladeClient, dirPath: string): Promise<UserHomeEntry[]> {
  const { dirs } = cachesFor(client)
  const hit = dirs.get(dirPath)
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    return hit.entries
  }
  const entries = client.json<UserHomeEntry[]>("GET", `/api/agent-board/ls/${encodeURIComponent(dirPath)}`)
  entries.catch(() => dirs.delete(dirPath))
  dirs.set(dirPath, { at: Date.now(), entries })
  return entries
}

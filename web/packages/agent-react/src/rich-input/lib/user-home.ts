import type { BladeClient } from "@blade-hq/agent-client"
import { onInputCachesReset } from "../../chat/runtime/input-cache-reset"

/** 沙盒运行环境里 HOME 恒定挂在 `/root`；接口拿不到时用它兜底。 */
const SANDBOX_HOME_ROOT = "/root"

export interface UserHomeEntry {
  name: string
  path: string
  is_dir: boolean
}

export interface UserHomeRuntime {
  /** 云电脑 HOME 的绝对路径。沙盒是 `/root`，daemon 是它自报的用户目录。 */
  homePath: string
  /** Windows daemon 的路径用反斜杠，拼子目录时不能写死 `/`。 */
  separator: "/" | "\\"
}

const SANDBOX_RUNTIME: UserHomeRuntime = { homePath: SANDBOX_HOME_ROOT, separator: "/" }

/**
 * 缓存时长。这里的缓存只为了让一轮连续输入不重复请求，不是长期持有：运行
 * 环境能在设置面板里当场改（`RuntimePanel` 写 `runtime.default`），永久缓存
 * 会让改完回首页的 `@` 一直按旧 HOME 取路径、被后端判为越界而空着，直到整页
 * 刷新。给同一个短 TTL，切换后自己就恢复了。
 */
const CACHE_TTL_MS = 15_000

/** 按 client 分开（不同后端、不同身份互不串），换身份时经 `resetInputCaches` 清空。 */
interface HomeCaches {
  runtime: { at: number; request: Promise<UserHomeRuntime> } | null
  dirs: Map<string, { at: number; entries: Promise<UserHomeEntry[]> }>
}
const cachesByClient = new WeakMap<BladeClient, HomeCaches>()
let lastResolvedRuntime = SANDBOX_RUNTIME

function cachesFor(client: BladeClient): HomeCaches {
  const existing = cachesByClient.get(client)
  if (existing) return existing
  const caches: HomeCaches = { runtime: null, dirs: new Map() }
  cachesByClient.set(client, caches)
  onInputCachesReset(client, () => {
    if (cachesByClient.get(client) === caches) cachesByClient.delete(client)
    lastResolvedRuntime = SANDBOX_RUNTIME
  })
  return caches
}

/**
 * 用户云电脑的 HOME 位置。不能假定是 `/root`：用户把某台 daemon 设成默认运行
 * 环境时，HOME 是它自报的路径（`/home/alice`、`C:\Users\alice`），拿 `/root`
 * 去问会被判为越界，补全菜单就会静默空掉。
 */
export function getUserHomeRuntime(client: BladeClient): Promise<UserHomeRuntime> {
  const caches = cachesFor(client)
  if (caches.runtime && Date.now() - caches.runtime.at < CACHE_TTL_MS) {
    return caches.runtime.request
  }
  const request = client
    .json<{ home_path?: string; os?: string }>("GET", "/api/agent-board/workspace-runtime")
    .then((runtime) => {
      const homePath = (runtime.home_path ?? "").trim() || SANDBOX_HOME_ROOT
      const resolved: UserHomeRuntime = {
        homePath,
        separator: (runtime.os ?? "").toLowerCase().startsWith("windows") ? "\\" : "/",
      }
      lastResolvedRuntime = resolved
      return resolved
    })
    .catch(() => {
      // 失败不留缓存，下次重试。
      if (caches.runtime?.request === request) caches.runtime = null
      return SANDBOX_RUNTIME
    })
  caches.runtime = { at: Date.now(), request }
  return request
}

/**
 * 最近一次解析出的运行环境。补全菜单渲染时条目已经拉好了，此时运行环境必然
 * 已解析——同步读一份，省得把 Promise 传进渲染路径。
 */
export function getLastUserHomeRuntime(): UserHomeRuntime {
  return lastResolvedRuntime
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

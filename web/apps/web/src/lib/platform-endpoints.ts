import {
  EMPTY_PLATFORM_ENDPOINTS,
  loadPlatformEndpoints,
  resolveServiceUrl,
  type PlatformEndpoints,
  type PlatformServiceName,
} from "@blade-hq/agent-client/internal"
import { useSyncExternalStore } from "react"

/**
 * 部署的服务表（config.json 的 `services`）。
 *
 * 定位是后台任务：拿不到表只影响「服务与应用管理」「Blade Hub」这类入口，不该让整个
 * 应用干等——所以加载发生在挂载之后，结果通过订阅发布出去。之前这里是「挂载前 await
 * 一次、之后读模块变量」，消费方拿到的永远是加载那一刻的值，服务表晚到就永久停在
 * 「未配置」，不响应也不重试。
 */
let endpoints: PlatformEndpoints = EMPTY_PLATFORM_ENDPOINTS
let loading: Promise<void> | null = null
const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function publish(next: PlatformEndpoints) {
  endpoints = next
  for (const listener of [...listeners]) listener()
}

/** 应用内单飞：重复调用共享同一次加载。失败保持空表，不阻塞也不重试。 */
export function initializePlatformEndpoints(): Promise<void> {
  if (!loading) {
    const deploymentBaseUrl = new URL(import.meta.env.BASE_URL, document.baseURI).toString()
    loading = loadPlatformEndpoints({ baseUrl: deploymentBaseUrl }).then(publish, () => undefined)
  }
  return loading
}

/** 同步读取当前快照：命令式的打开链接用它取地址，比如点击时的兜底。 */
export function platformServiceUrl(name: PlatformServiceName, path = ""): string | null {
  return resolveServiceUrl(endpoints, name, path)
}

/**
 * 响应式读取服务地址。服务表异步到位后消费方自动拿到地址，不需要刷新页面，
 * 也不会把「加载中」永久当成「未配置」。
 */
export function usePlatformServiceUrl(name: PlatformServiceName, path = ""): string | null {
  return useSyncExternalStore(
    subscribe,
    () => resolveServiceUrl(endpoints, name, path),
    () => null,
  )
}

import { releaseSocketConnection } from "@/agent/sockets/startup-connection-gate"
import { useAuthStore } from "@/agent"
import { getActiveQueryClient } from "@/agent/lib/auth-query-cache"
import { userProfileQueryOptions } from "@/components/profile/user-profile-query"
import { useConfigStore } from "@/stores/config-store"
import { useSyncExternalStore } from "react"
import { EMBED_AUTH_RETRY_MS, waitForEmbedAuth } from "./embed-auth-wait"

/**
 * 应用启动协调器。
 *
 * 冷启动真正有依赖顺序的只有身份：`hydrateFromCookie()` 之前不该取用户数据、也不该
 * 建 socket 连接。其他事情（平台服务表、`/api/config`、浏览器预览设置）都可以后台跑，
 * 谁先到谁先生效，不必让整棵树等它们。
 *
 * 启动 Promise 是幂等的：StrictMode 的挂载/清理只是重复订阅，取消不了启动，也不会
 * 因为第一次完成通知被清理掉就丢掉结果。
 */

const isShareEntry = location.pathname.startsWith("/share/") || location.pathname.startsWith("/anonymous/")

let ready = false
let started = false
const listeners = new Set<() => void>()

function markReady() {
  if (ready) return
  ready = true
  for (const listener of [...listeners]) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function isReady() {
  return ready
}

export function startAppBootstrap(): void {
  if (started) return
  started = true

  if (isShareEntry) {
    releaseSocketConnection()
    markReady()
    return
  }

  void runBootstrap()
}

async function runBootstrap(): Promise<void> {
  try {
    for (;;) {
      try {
        await useAuthStore.getState().hydrateFromCookie()
      } catch {
        // 这一次没认到人。嵌在父页面里就再等，不放行登录页。
      }
      const state = useAuthStore.getState()
      if (state.user || state.loggingOut || !waitForEmbedAuth()) break
      await new Promise((resolve) => window.setTimeout(resolve, EMBED_AUTH_RETRY_MS))
    }
  } finally {
    releaseSocketConnection()
    markReady()
  }

  const user = useAuthStore.getState().user
  if (!user) {
    return
  }

  // 资料 query 与路由模块下载并行：key/queryFn/staleTime 与 UserProfileGate 完全一致，
  // 在途请求被直接复用；拿到的结果会随 QueryClient 一起被登出流程换掉，不会写进新身份。
  void getActiveQueryClient()
    .prefetchQuery(userProfileQueryOptions(user.id))
    .catch(() => undefined)

  // 浏览器预览设置是后台偏好，不参与首屏渲染；没有用户时不发这个请求。
  void useConfigStore.getState().hydratePersistentDefault()
}

export function useAppReady(): boolean {
  return useSyncExternalStore(subscribe, isReady, isReady)
}

import { type ReactNode, useEffect, useRef } from "react"
import { configureClient, type ClientAuthConfig } from "../api/client"
import { initSocket } from "../api/socket"

export type AgentKitProviderProps = {
  children: ReactNode
  /** REST 与 Socket 共用基址（无尾部斜杠） */
  baseUrl: string
  /** Socket 基址；默认与 `baseUrl` 相同 */
  backendUrl?: string
  /**
   * 自定义凭证；省略时与现有 BA 一致，使用全局 `useAuthStore`。
   * 回调经 ref 读取，无需稳定 `auth` 对象引用；勿将 `auth` 放入会触发 Socket 重建的依赖。
   */
  auth?: ClientAuthConfig
}

/**
 * 宿主应用根节点包装：写入 `baseUrl`、可选注入 `auth`、初始化 Socket。
 * 与 `main.tsx` 手写 `setBaseUrl` + `initSocket` 二选一，避免重复初始化。
 */
export function AgentKitProvider({ baseUrl, backendUrl, auth, children }: AgentKitProviderProps) {
  const authRef = useRef(auth)
  authRef.current = auth
  const hasAuth = auth != null

  useEffect(() => {
    if (hasAuth) {
      const injected: ClientAuthConfig = {
        getAccessToken: () => authRef.current?.getAccessToken() ?? null,
        getSocketToken: authRef.current?.getSocketToken
          ? () => authRef.current?.getSocketToken?.() ?? null
          : undefined,
      }
      configureClient({ baseUrl, auth: injected })
    } else {
      configureClient({ baseUrl })
    }
  }, [baseUrl, hasAuth])

  useEffect(() => {
    const endpoint = (backendUrl ?? baseUrl).trim().replace(/\/$/, "")
    initSocket(endpoint)
  }, [baseUrl, backendUrl])

  return children
}

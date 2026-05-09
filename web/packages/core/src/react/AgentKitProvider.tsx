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
   * 建议父组件对回调使用 `useCallback` 稳定引用。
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

  useEffect(() => {
    const endpoint = (backendUrl ?? baseUrl).trim().replace(/\/$/, "")
    if (auth) {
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
    initSocket(endpoint)
  }, [baseUrl, backendUrl, auth])

  return children
}

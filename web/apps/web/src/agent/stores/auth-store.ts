import { create } from "zustand"
import { createJSONStorage, persist } from "zustand/middleware"
import * as authApi from "../api/auth"
import { BladeApiError } from "@blade-hq/agent-client"
import {
  clearAuthenticatedQueryCache,
  replaceAuthenticatedQueryClient,
} from "../lib/auth-query-cache"
import { agentSocket } from "../sockets/socket-state"
import {
  connectMachineAfterAuth,
  disconnectMachineForAuth,
  prepareExtensionPackage,
} from "../lib/desktop-bridge"
import { createClientActions, type ClientAwareState } from "./client-aware"
import { useSessionStore } from "./session-store"

interface User {
  id: string
  username: string
  display_name?: string | null
  avatar_url: string | null
  is_admin?: boolean
}

interface AuthState extends ClientAwareState {
  token: string | null
  socketAuthToken: string | null
  user: User | null
  loading: boolean
  error: string | null
  authEpoch: number
  loggingOut: boolean

  logout: () => void
  checkAuth: () => Promise<void>
  hydrateFromCookie: () => Promise<void>
}

type PersistedAuthState = Pick<AuthState, "token" | "user">

const noopStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
}

function shouldClearPersistedAuthState(value: string): boolean {
  try {
    const parsed = JSON.parse(value) as {
      state?: PersistedAuthState | null
    }
    return parsed.state?.token == null && parsed.state?.user == null
  } catch {
    return false
  }
}

const authStorage = createJSONStorage<PersistedAuthState>(() => {
  if (typeof localStorage === "undefined") {
    return noopStorage
  }

  return {
    getItem: (name) => localStorage.getItem(name),
    setItem: (name, value) => {
      if (shouldClearPersistedAuthState(value)) {
        localStorage.removeItem(name)
        return
      }

      localStorage.setItem(name, value)
    },
    removeItem: (name) => localStorage.removeItem(name),
  }
})

let extensionPreparedFor: string | null = null

function prepareExtensionAfterAuth(userId: string): void {
  const origin = typeof window === "undefined" ? "unknown" : window.location.origin
  const key = `${origin}:${userId}`
  if (extensionPreparedFor === key || typeof prepareExtensionPackage !== "function") return
  extensionPreparedFor = key
  void prepareExtensionPackage().catch((error) => {
    extensionPreparedFor = null
    console.warn("Blade browser extension preparation failed", error)
  })
}

function connectDesktopAfterAuth(get: () => AuthState, userId: string): void {
  const epoch = get().authEpoch
  void connectMachineAfterAuth(userId, () => {
    const state = get()
    return !state.loggingOut && state.authEpoch === epoch && state.user?.id === userId
      && Boolean(state.token || state.socketAuthToken)
  }).catch((error) => {
    // Connection failure must not clear an already confirmed Web identity.
    console.warn("Blade 本机连接失败", error)
  })
}

function finishAuth(
  set: (partial: Partial<AuthState>) => void,
  get: () => AuthState,
  payload: { token: string; user: User },
) {
  if (get().loggingOut) return
  set({
    token: payload.token,
    socketAuthToken: null,
    user: payload.user,
    loading: false,
    error: null,
    authEpoch: get().authEpoch + (get().user?.id === payload.user.id ? 0 : 1),
  })
  agentSocket?.reconnect()
  // 桌面客户端：身份确认成功后自动连接本机。这里不根据持久化的 user 直接启动，
  // 只在服务端确认（getMe 成功）之后才请求主进程连本机。
  connectDesktopAfterAuth(get, payload.user.id)
  prepareExtensionAfterAuth(payload.user.id)
}

function finishCookieHydration(
  set: (partial: Partial<AuthState>) => void,
  get: () => AuthState,
  payload: { token: string; user: User },
) {
  if (get().loggingOut) return
  set({
    token: null,
    socketAuthToken: payload.token,
    user: payload.user,
    loading: false,
    error: null,
    authEpoch: get().authEpoch + (get().user?.id === payload.user.id ? 0 : 1),
  })
  agentSocket?.reconnect()
  // cookie/SSO 恢复同样只有确认成功后才连本机。
  connectDesktopAfterAuth(get, payload.user.id)
  prepareExtensionAfterAuth(payload.user.id)
}

function toUser(info: authApi.UserInfo): User {
  return {
    id: info.id,
    username: info.username,
    display_name: info.display_name,
    avatar_url: info.avatar_url,
    is_admin: info.is_admin,
  }
}

function isCredentialRejected(error: unknown): boolean {
  return error instanceof BladeApiError && (error.status === 401 || error.status === 403)
}

function finishLocalLogout(set: (partial: Partial<AuthState>) => void) {
  extensionPreparedFor = null
  set({ token: null, socketAuthToken: null, user: null, loading: false, error: null, loggingOut: false })
  // 旧 mutation 无法取消；更换 client 后，它们的回调只能写入已脱离 Provider 的旧缓存。
  replaceAuthenticatedQueryClient()
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      ...createClientActions(set),
      token: null,
      socketAuthToken: null,
      user: null,
      loading: false,
      error: null,
      authEpoch: 0,
      loggingOut: false,

      logout: () => {
        if (get().loggingOut) return
        set({ loggingOut: true, authEpoch: get().authEpoch + 1 })
        agentSocket?.disconnect()
        useSessionStore.getState().reset()
        clearAuthenticatedQueryCache()
        // 桌面客户端：先尽力断开客户端自己托管的 daemon，再完成退出。
        // 断开必须有超时，不能因为 daemon 卡死而让用户一直保持登录态。
        void (async () => {
          try {
            await Promise.race([
              disconnectMachineForAuth(),
              new Promise<void>((resolve) => window.setTimeout(resolve, 5000)),
            ])
          } catch {
            // 即使断开请求失败，也继续清理 Web 登录态；主进程退出时会再次回收。
          }
          let logoutUrl = ""
          try {
            // 先调用后端清本地 session，并取得 OAuth logout URL。
            const result = await Promise.race([
              authApi.logout(),
              new Promise<{ logout_url?: string | null }>((resolve) =>
                window.setTimeout(() => resolve({ logout_url: "" }), 8000),
              ),
            ])
            logoutUrl = result.logout_url || ""
          } catch {
            // 网络异常时仍然必须清理本地 token、持久化身份和查询缓存。
          } finally {
            finishLocalLogout(set)
          }
          if (logoutUrl) {
            const redirect = encodeURIComponent(window.location.origin)
            const sep = logoutUrl.includes("?") ? "&" : "?"
            window.location.href = `${logoutUrl}${sep}redirect=${redirect}`
          }
        })()
      },

      checkAuth: async () => {
        const token = get().token
        const epoch = get().authEpoch
        if (!token) return
        try {
          const auth = await authApi.getMe()
          if (get().authEpoch !== epoch) return
          finishAuth(set, get, { token: auth.token, user: toUser(auth) })
        } catch (error) {
          if (get().loggingOut || get().authEpoch !== epoch) return
          if (!isCredentialRejected(error)) {
            set({ loading: false, error: "暂时无法确认登录状态，请检查网络后重试" })
            return
          }
          set({ token: null, socketAuthToken: null, user: null, error: null, authEpoch: get().authEpoch + 1 })
          useSessionStore.getState().reset()
          // 凭据失效：停止使用旧身份，断开本机连接。
          void disconnectMachineForAuth()
        }
      },

      hydrateFromCookie: async () => {
        set({ loading: true, error: null })
        const previousToken = get().token
        let epoch = get().authEpoch

        if (previousToken) {
          try {
            const auth = await authApi.getMe()
            if (get().authEpoch !== epoch) return
            finishAuth(set, get, { token: auth.token, user: toUser(auth) })
            return
          } catch (error) {
            if (get().loggingOut || get().authEpoch !== epoch) return
            if (!isCredentialRejected(error)) {
              set({ loading: false, error: "暂时无法确认登录状态，请检查网络后重试" })
              return
            }
            set({ token: null, socketAuthToken: null, user: null, error: null, authEpoch: get().authEpoch + 1 })
            useSessionStore.getState().reset()
            epoch = get().authEpoch
            void disconnectMachineForAuth()
          }
        }

        try {
          const auth = await authApi.getMe()
          if (get().authEpoch !== epoch) return
          finishCookieHydration(set, get, { token: auth.token, user: toUser(auth) })
        } catch (error) {
          if (get().loggingOut || get().authEpoch !== epoch) return
          if (!isCredentialRejected(error)) {
            set({ loading: false, error: "暂时无法恢复登录状态，请检查网络后重试" })
            return
          }
          set({
            token: null,
            socketAuthToken: null,
            user: null,
            loading: false,
            error: null,
            authEpoch: get().authEpoch + 1,
          })
          useSessionStore.getState().reset()
          void disconnectMachineForAuth()
        }
      },
    }),
    {
      name: "agent-auth",
      storage: authStorage,
      partialize: (state) => {
        if (state.socketAuthToken) {
          return { token: null, user: null }
        }
        return { token: state.token, user: state.user }
      },
    },
  ),
)

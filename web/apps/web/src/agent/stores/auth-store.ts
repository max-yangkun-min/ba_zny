import { toast } from "sonner"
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

  endBrowserLogin: (reason: "expired" | "changed") => void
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
    console.warn("Blade 本机连接失败", error)
  })
}

function finishAuth(
  set: (partial: Partial<AuthState>) => void,
  get: () => AuthState,
  payload: { token: string; user: User },
) {
  if (get().loggingOut) return
  const token = payload.token || get().token
  const sameLogin = get().user?.id === payload.user.id && get().token === token
  set({
    token,
    socketAuthToken: null,
    user: payload.user,
    loading: false,
    error: null,
    authEpoch: get().authEpoch + (sameLogin ? 0 : 1),
  })
  agentSocket?.reconnect()
  connectDesktopAfterAuth(get, payload.user.id)
  prepareExtensionAfterAuth(payload.user.id)
}

function finishCookieHydration(
  set: (partial: Partial<AuthState>) => void,
  get: () => AuthState,
  payload: { token: string; user: User },
) {
  if (get().loggingOut) return
  const sameLogin = get().user?.id === payload.user.id && get().socketAuthToken === payload.token
  set({
    token: null,
    socketAuthToken: payload.token,
    user: payload.user,
    loading: false,
    error: null,
    authEpoch: get().authEpoch + (sameLogin ? 0 : 1),
  })
  agentSocket?.reconnect()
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

      endBrowserLogin: (reason) => {
        set({ authEpoch: get().authEpoch + 1 })
        agentSocket?.disconnect()
        useSessionStore.getState().reset()
        if (reason === "expired") window.history.replaceState(window.history.state, "", "/login?logged_out=1")
        finishLocalLogout(set)
        if (reason === "changed") window.location.replace("/")
        else void disconnectMachineForAuth()
      },

      logout: () => {
        if (get().loggingOut) return
        set({ loggingOut: true, authEpoch: get().authEpoch + 1 })
        agentSocket?.disconnect()
        useSessionStore.getState().reset()
        clearAuthenticatedQueryCache()
        void (async () => {
          try {
            await Promise.race([
              disconnectMachineForAuth(),
              new Promise<void>((resolve) => window.setTimeout(resolve, 5000)),
            ])
          } catch {
          }
          try {
            const result = await authApi.logout()
            const landing = new URL("/login?logged_out=1", window.location.origin)
            const logoutUrl = result.logout_url ? new URL(result.logout_url, window.location.origin) : null
            if (logoutUrl) logoutUrl.searchParams.set("redirect", landing.toString())
            window.history.replaceState(window.history.state, "", landing.toString())
            finishLocalLogout(set)
            if (logoutUrl) window.location.href = logoutUrl.toString()
          } catch {
            set({ loggingOut: false, error: "退出登录失败，请检查网络后重试" })
            agentSocket?.reconnect()
            const userId = get().user?.id
            if (userId) connectDesktopAfterAuth(get, userId)
            toast.error("退出登录失败，请检查网络后重试")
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
          void disconnectMachineForAuth()
        }
      },

      hydrateFromCookie: async () => {
        if (window.location.pathname === "/login"
          && new URLSearchParams(window.location.search).get("logged_out") === "1") {
          set({ authEpoch: get().authEpoch + 1 })
          finishLocalLogout(set)
          return
        }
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

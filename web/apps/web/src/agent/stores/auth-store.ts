import { create } from "zustand"
import { createJSONStorage, persist } from "zustand/middleware"
import * as authApi from "../api/auth"
import {
  clearAuthenticatedQueryCache,
  replaceAuthenticatedQueryClient,
} from "../lib/auth-query-cache"
import { agentSocket } from "../sockets/socket-state"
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

function finishLocalLogout(set: (partial: Partial<AuthState>) => void) {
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
        // 先调后端清本地 session + 拿 OAuth logout URL，再跳转清 SSO cookie
        // 不提前 set token=null，避免 LoginPage 渲染后自动跳 OAuth 和 logout 跳转竞争
        void authApi
          .logout()
          .then(({ logout_url }) => {
            finishLocalLogout(set)
            if (logout_url) {
              const redirect = encodeURIComponent(window.location.origin)
              const sep = logout_url.includes("?") ? "&" : "?"
              window.location.href = `${logout_url}${sep}redirect=${redirect}`
            }
          })
          .catch(() => {
            // 即使后端调用失败也要清本地状态
            finishLocalLogout(set)
          })
      },

      checkAuth: async () => {
        const token = get().token
        const epoch = get().authEpoch
        if (!token) return
        try {
          const auth = await authApi.getMe()
          if (get().authEpoch !== epoch) return
          finishAuth(set, get, { token: auth.token, user: toUser(auth) })
        } catch {
          if (get().loggingOut || get().authEpoch !== epoch) return
          set({ token: null, socketAuthToken: null, user: null, error: null, authEpoch: get().authEpoch + 1 })
          useSessionStore.getState().reset()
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
          } catch {
            if (get().loggingOut || get().authEpoch !== epoch) return
            set({ token: null, socketAuthToken: null, user: null, error: null, authEpoch: get().authEpoch + 1 })
            useSessionStore.getState().reset()
            epoch = get().authEpoch
          }
        }

        try {
          const auth = await authApi.getMe()
          if (get().authEpoch !== epoch) return
          finishCookieHydration(set, get, { token: auth.token, user: toUser(auth) })
        } catch {
          if (get().loggingOut || get().authEpoch !== epoch) return
          set({
            token: null,
            socketAuthToken: null,
            user: null,
            loading: false,
            error: null,
            authEpoch: get().authEpoch + 1,
          })
          useSessionStore.getState().reset()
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

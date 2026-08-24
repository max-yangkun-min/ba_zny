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

function finishAuth(set: (partial: Partial<AuthState>) => void, payload: { token: string; user: User }) {
  set({
    token: payload.token,
    socketAuthToken: null,
    user: payload.user,
    loading: false,
    error: null,
  })
  agentSocket?.reconnect()
}

function finishCookieHydration(
  set: (partial: Partial<AuthState>) => void,
  payload: { token: string; user: User },
) {
  set({
    token: null,
    socketAuthToken: payload.token,
    user: payload.user,
    loading: false,
    error: null,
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
  set({ token: null, socketAuthToken: null, user: null, error: null })
  // 旧 mutation 无法取消；更换 client 后，它们的回调只能写入已脱离 Provider 的旧缓存。
  replaceAuthenticatedQueryClient()
}

function appParentLogoutUrl(): string | null {
  if (typeof window === "undefined") return null
  const { hostname, port, protocol } = window.location
  const labels = hostname.split(".").filter(Boolean)
  if (labels.length < 2 || labels[0] === "app") return null
  const appHost = ["app", ...labels.slice(1)].join(".")
  return `${protocol}//${appHost}${port ? `:${port}` : ""}/app-auth/logout`
}

function clearAppParentCookies(): Promise<void> {
  const url = appParentLogoutUrl()
  if (!url || typeof document === "undefined") return Promise.resolve()

  return new Promise((resolve) => {
    const iframe = document.createElement("iframe")
    let done = false
    const cleanup = () => {
      if (done) return
      done = true
      iframe.remove()
      resolve()
    }
    iframe.style.display = "none"
    iframe.onload = cleanup
    iframe.onerror = cleanup
    iframe.src = url
    document.body.appendChild(iframe)
    window.setTimeout(cleanup, 500)
  })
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

      logout: () => {
        agentSocket?.disconnect()
        useSessionStore.getState().reset()
        clearAuthenticatedQueryCache()
        // 先调后端清本地 session + 拿 OAuth logout URL，再跳转清 SSO cookie
        // 不提前 set token=null，避免 LoginPage 渲染后自动跳 OAuth 和 logout 跳转竞争
        void authApi
          .logout()
          .then(({ logout_url }) => {
            finishLocalLogout(set)
            const parentLogout = clearAppParentCookies()
            if (logout_url) {
              void parentLogout.finally(() => {
                const redirect = encodeURIComponent(window.location.origin)
                const sep = logout_url.includes("?") ? "&" : "?"
                window.location.href = `${logout_url}${sep}redirect=${redirect}`
              })
            }
          })
          .catch(() => {
            // 即使后端调用失败也要清本地状态
            finishLocalLogout(set)
            void clearAppParentCookies()
          })
      },

      checkAuth: async () => {
        const token = get().token
        if (!token) return
        try {
          const auth = await authApi.getMe()
          finishAuth(set, { token: auth.token, user: toUser(auth) })
        } catch {
          set({ token: null, socketAuthToken: null, user: null, error: null })
          useSessionStore.getState().reset()
        }
      },

      hydrateFromCookie: async () => {
        set({ loading: true, error: null })
        const previousToken = get().token

        if (previousToken) {
          try {
            const auth = await authApi.getMe()
            finishAuth(set, { token: auth.token, user: toUser(auth) })
            return
          } catch {
            set({ token: null, socketAuthToken: null, user: null, error: null })
            useSessionStore.getState().reset()
          }
        }

        try {
          const auth = await authApi.getMe()
          finishCookieHydration(set, { token: auth.token, user: toUser(auth) })
        } catch {
          set({
            token: null,
            socketAuthToken: null,
            user: null,
            loading: false,
            error: null,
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

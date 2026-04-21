import { create } from "zustand"
import { createJSONStorage, persist } from "zustand/middleware"
import * as authApi from "../api/auth"
import { agentSocket } from "../api/socket"
import { useSessionStore } from "./session-store"

interface User {
  id: string
  username: string
  avatar_url: string | null
}

interface AuthState {
  // Bearer-login token：持久化到 localStorage，用于 REST Authorization / 资源 URL token
  token: string | null
  // Cookie/SSO 水合出来的 token：仅内存保留，Vite dev proxy 不会把 HttpOnly
  // blade_token cookie 带到 socket.io 握手，所以需要用这个字段塞进 socket.auth。
  // REST 继续走 credentials: include 的 cookie 路径，不需要 bearer。
  socketAuthToken: string | null
  user: User | null
  loading: boolean
  error: string | null

  login: (username: string, password: string) => Promise<void>
  register: (username: string, password: string) => Promise<void>
  setToken: (token: string) => Promise<void>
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
  useSessionStore
    .getState()
    .fetchSessions()
    .catch(() => {})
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
  useSessionStore
    .getState()
    .fetchSessions()
    .catch(() => {})
}

function toUser(info: authApi.UserInfo): User {
  return {
    id: info.id,
    username: info.username,
    avatar_url: info.avatar_url,
  }
}

async function authAction(
  set: (partial: Partial<AuthState>) => void,
  apiFn: (username: string, password: string) => Promise<{ token: string; user: User }>,
  username: string,
  password: string,
) {
  set({ loading: true, error: null })
  try {
    const res = await apiFn(username, password)
    finishAuth(set, res)
  } catch (e) {
    set({ loading: false, error: (e as Error).message })
    throw e
  }
}

export const useAuthStore = create<AuthState>()(
  persist(
    (set, get) => ({
      token: null,
      socketAuthToken: null,
      user: null,
      loading: false,
      error: null,

      login: (username, password) => authAction(set, authApi.login, username, password),
      register: (username, password) => authAction(set, authApi.register, username, password),
      setToken: async (token) => {
        set({ token, socketAuthToken: null, loading: true, error: null })
        try {
          const auth = await authApi.getMe()
          finishAuth(set, { token: auth.token, user: toUser(auth) })
        } catch (e) {
          set({ token: null, socketAuthToken: null, user: null, loading: false, error: (e as Error).message })
          useSessionStore.getState().reset()
          throw e
        }
      },

      logout: () => {
        void authApi.logout().catch(() => {})
        set({ token: null, socketAuthToken: null, user: null, error: null })
        agentSocket?.disconnect()
        useSessionStore.getState().reset()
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
        // Cookie/SSO 水合出来的会话不往 localStorage 落盘：HttpOnly cookie 是
        // source of truth，下次加载页面重新水合即可。如果持久化 user 但不持久
        // token，刷新的一瞬间 UI 会出现"有用户但未登录"的闪现状态。
        if (state.socketAuthToken) {
          return { token: null, user: null }
        }
        return { token: state.token, user: state.user }
      },
    },
  ),
)

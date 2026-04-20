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
  token: string | null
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

let suppressPersistWrites = false

function withoutPersistWrites<T>(fn: () => T): T {
  suppressPersistWrites = true
  try {
    return fn()
  } finally {
    suppressPersistWrites = false
  }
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
      if (suppressPersistWrites) {
        return
      }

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
  set({ token: payload.token, user: payload.user, loading: false, error: null })
  agentSocket?.reconnect()
  useSessionStore
    .getState()
    .fetchSessions()
    .catch(() => {})
}

function finishCookieHydration(
  set: (partial: Partial<AuthState>) => void,
  payload: { user: User },
) {
  withoutPersistWrites(() => {
    set({ token: null, user: payload.user, loading: false, error: null })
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
      user: null,
      loading: false,
      error: null,

      login: (username, password) => authAction(set, authApi.login, username, password),
      register: (username, password) => authAction(set, authApi.register, username, password),
      setToken: async (token) => {
        set({ token, loading: true, error: null })
        try {
          const auth = await authApi.getMe()
          finishAuth(set, { token: auth.token, user: toUser(auth) })
        } catch (e) {
          set({ token: null, user: null, loading: false, error: (e as Error).message })
          useSessionStore.getState().reset()
          throw e
        }
      },

      logout: () => {
        void authApi.logout().catch(() => {})
        set({ token: null, user: null, error: null })
        useSessionStore.getState().reset()
      },

      checkAuth: async () => {
        const token = get().token
        if (!token) return
        try {
          const auth = await authApi.getMe()
          finishAuth(set, { token: auth.token, user: toUser(auth) })
        } catch {
          set({ token: null, user: null, error: null })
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
            set({ token: null, user: null, error: null })
            useSessionStore.getState().reset()
          }
        }

        try {
          const auth = await authApi.getMe()
          finishCookieHydration(set, { user: toUser(auth) })
        } catch {
          set({
            token: null,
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
      partialize: (state) => ({ token: state.token, user: state.user }),
    },
  ),
)

import { create } from "zustand"
import { persist } from "zustand/middleware"
import * as authApi from "../api/auth"
import { agentSocket } from "../api/socket"
import { useSessionStore } from "./session-store"

const SKIP_AUTO_OAUTH_ONCE_KEY = "blade-skip-auto-oauth-once"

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
}

function finishAuth(set: (partial: Partial<AuthState>) => void, payload: { token: string; user: User }) {
  set({ token: payload.token, user: payload.user, loading: false, error: null })
  agentSocket?.reconnect()
  useSessionStore
    .getState()
    .fetchSessions()
    .catch(() => {})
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
          const user = await authApi.getMe()
          finishAuth(set, { token, user })
        } catch (e) {
          set({ token: null, user: null, loading: false, error: (e as Error).message })
          useSessionStore.getState().reset()
          throw e
        }
      },

      logout: () => {
        void authApi.logout().catch(() => {})
        if (typeof window !== "undefined") {
          window.sessionStorage.setItem(SKIP_AUTO_OAUTH_ONCE_KEY, "1")
        }
        set({ token: null, user: null, error: null })
        useSessionStore.getState().reset()
      },

      checkAuth: async () => {
        const token = get().token
        if (!token) return
        try {
          const user = await authApi.getMe()
          set({ token, user, error: null })
          useSessionStore
            .getState()
            .fetchSessions()
            .catch(() => {})
        } catch {
          set({ token: null, user: null, error: null })
          useSessionStore.getState().reset()
        }
      },
    }),
    {
      name: "agent-auth",
      partialize: (state) => ({ token: state.token, user: state.user }),
    },
  ),
)

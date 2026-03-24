import { create } from "zustand"
import { persist } from "zustand/middleware"
import * as authApi from "../api/auth"
import { agentSocket } from "../api/socket"
import { useSessionStore } from "./session-store"

interface User {
  id: string
  username: string
}

interface AuthState {
  token: string | null
  user: User | null
  loading: boolean
  error: string | null

  login: (username: string, password: string) => Promise<void>
  register: (username: string, password: string) => Promise<void>
  logout: () => void
  checkAuth: () => Promise<void>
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
    set({ token: res.token, user: res.user, loading: false })
    agentSocket?.reconnect()
    useSessionStore
      .getState()
      .fetchSessions()
      .catch(() => {})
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

      logout: () => {
        set({ token: null, user: null })
        useSessionStore.getState().reset()
      },

      checkAuth: async () => {
        const token = get().token
        if (!token) return
        try {
          const user = await authApi.getMe()
          set({ token, user })
          useSessionStore
            .getState()
            .fetchSessions()
            .catch(() => {})
        } catch {
          set({ token: null, user: null })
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

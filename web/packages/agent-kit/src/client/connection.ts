export interface BladeAuthenticatedUser {
  id: string
  username: string
  display_name?: string | null
  avatar_url: string | null
}

export interface BladeStoredAuth {
  accessToken: string
  user: BladeAuthenticatedUser
  savedAt: string
}

export interface BladeAuthStorage {
  get(key: string): BladeStoredAuth | null | Promise<BladeStoredAuth | null>
  set(key: string, value: BladeStoredAuth): void | Promise<void>
  remove(key: string): void | Promise<void>
}

export type BladeConnectionStatus =
  | "checking_service"
  | "service_unavailable"
  | "signed_out"
  | "waiting_for_authorization"
  | "connecting"
  | "connected"
  | "expired"
  | "configuration_error"

export type BladeConnectionErrorCode =
  | "invalid_url"
  | "service_unreachable"
  | "not_blade_agent"
  | "incompatible_server"
  | "mixed_content"
  | "popup_blocked"
  | "popup_closed"
  | "authorization_denied"
  | "authorization_expired"
  | "origin_mismatch"
  | "invalid_credentials"
  | "token_exchange_failed"

export class BladeConnectionError extends Error {
  readonly code: BladeConnectionErrorCode

  constructor(code: BladeConnectionErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = "BladeConnectionError"
    this.code = code
  }
}

export interface BladeConnectionSnapshot {
  status: BladeConnectionStatus
  baseUrl: string
  user: BladeAuthenticatedUser | null
  error: BladeConnectionError | null
  persistent: boolean
  managedBySdk: boolean
}

export interface BladeServiceInfo {
  status: "ok"
  service: "blade-agent"
  sdk_auth_version: "1"
}

export interface BladePopupOptions {
  timeoutMs?: number
  windowFeatures?: string
}

export function createMemoryAuthStorage(): BladeAuthStorage {
  const values = new Map<string, BladeStoredAuth>()
  return {
    get: (key) => values.get(key) ?? null,
    set: (key, value) => {
      values.set(key, value)
    },
    remove: (key) => {
      values.delete(key)
    },
  }
}

export function createLocalAuthStorage(): BladeAuthStorage {
  return {
    get(key) {
      const raw = window.localStorage.getItem(key)
      if (!raw) return null
      try {
        const value = JSON.parse(raw) as Partial<BladeStoredAuth>
        if (!value.accessToken || !value.user?.id || !value.user.username) return null
        return value as BladeStoredAuth
      } catch {
        window.localStorage.removeItem(key)
        return null
      }
    },
    set(key, value) {
      window.localStorage.setItem(key, JSON.stringify(value))
    },
    remove(key) {
      window.localStorage.removeItem(key)
    },
  }
}
